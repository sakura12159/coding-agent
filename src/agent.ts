import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as ui from "./ui.js"
import { McpManager } from "./mcp.js";
import { tools, type PermissionMode } from "./tools.js";
import { getLatestSessionId, loadSessionMetaData, saveSession, saveSessionMetaData, type SessionData } from "./session.js";
import { buildDynamicSystemPrompt, buildPlanModePrompt, buildStaticSystemPrompt, buildUserContextReminder } from "./prompt.js";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { type Message } from "@langchain/core/messages";
import { type DynamicStructuredTool } from "@langchain/core/tools";

const MAX_RETRIES = 2;

export type Model = ChatDeepSeek | ChatAnthropic | ChatOpenAI;
export type ModelProvider = "deepseek" | "anthropic" | "openai";
export type ReasoningEffort = "low" | "high" | "max";

export interface AgentOptions {
    permissionMode?: PermissionMode;
    modelName?: string;
    modelProvider?: ModelProvider;
    apiKey?: string;
    thinking?: boolean;
    reasoningEffort?: ReasoningEffort;
    resume?: boolean;
    sessionId?: string;
    maxTurns?: number;
    confirmFn?: ((message: string) => Promise<boolean>);
    // 子 agent 选项
    customSystemPrompt?: string;
    customTools?: DynamicStructuredTool[];
    isSubAgent?: boolean;
}

export class Agent {
    private model?: Model;
    private permissionMode: PermissionMode;
    private modelName: string;
    private modelProvider: ModelProvider;
    private thinking: boolean;
    private reasoningEffort: ReasoningEffort;
    private sessionId: string;
    private sessionStartedAt: string;
    private systemPrompt: string;
    private messages: Message[] = [];
    private tools: DynamicStructuredTool[] = [];
    private isSubAgent: boolean;

    // mcp
    private mcpManager = new McpManager();
    private mcpInitialized = false;

    // token 与成本控制
    private effectiveWindowTokens: number = 2e5;
    private totalInputTokens: number = 0;
    private totalOutputTokens: number = 0;
    private totalCacheHitInputTokens: number = 0;
    private totalCacheMissInputTokens: number = 0;
    private lastInputTokens: number = 0;
    private currentTurns: number = 0;
    private maxTurns?: number;

    // goal
    private activeGoal: {
        conditions: string;
        iterations: number;
        startedAt: string;
        lastReason: string;
    } | null = null;
    private goalStopped: boolean = false;

    // loop
    private pendingWakeUp: {
        delaySeconds: number;
        reason: string;
        prompt: string;
    } | null = null;
    private loopStopped: boolean = false;
    private scheduleWakeUpEnabled: boolean = false;

    // permission
    // auto 模式
    private autoConsecutiveDenials = 0;
    private autoTotalDenials = 0;
    // 路径白名单
    private confirmedPaths: Set<string> = new Set();

    // plan
    private planPermissionMode: PermissionMode | null = null;
    private planFilePath: string | null = null;
    private baseSystemPrompt: string;
    private userContextReminder: string = "";
    private contextCleared: boolean = false;

    // 压缩
    private lastApiCalledAt: number = 0;

    // memory todo
    //////////////////////

    // 中止
    private abortController: AbortController | null = null;

    // 子 agent
    private outputBuffer: string[] | null = [];

    // 其他
    private readFileState: Map<string, number> = new Map();  // 文件读取时间 absPath -> mtimeMs
    private loadedNestedClaudeMd: Set<string> = new Set();  // read_file 后已加载的子目录 CLAUDE.md 文件路径

    constructor(options: AgentOptions) {
        // 命令行参数
        this.permissionMode = options.permissionMode || "default";
        this.modelName = options.modelName || "deepseek-flash";
        this.modelProvider = options.modelProvider || "deepseek";
        this.thinking = options.thinking || false;
        this.reasoningEffort = options.reasoningEffort || "high";
        // 会话恢复或新建会话
        if (options.resume && !options.sessionId) {  // 继续上一个或指定会话
            // 未指定会话 id，加载上一个会话
            options.sessionId = getLatestSessionId() || undefined;
        }
        // 非继续会话或无历史会话，创建新会话
        if (!options.sessionId) {
            this.sessionId = randomUUID();
            this.sessionStartedAt = new Date().toISOString();
        } else { 
            const startedAt = loadSessionMetaData(options.sessionId)?.startedAt;
            if (startedAt) {
                this.sessionId = options.sessionId;
                this.sessionStartedAt = startedAt;
                this.restoreSession();  // 加载会话内容
            } else {  // 没有该会话 id 对应的会话历史
                ui.printInfo(`Session ${options.sessionId} history not found, new session is started.`);
                this.sessionId = randomUUID();
                this.sessionStartedAt = new Date().toISOString();
            }
        }
        this.maxTurns = options.maxTurns;
        this.confirmFn = options.confirmFn;
        // 初始化 langchain 模型
        this.model = this.initModel(options.apiKey);
        // 工具
        this.tools = tools;
        // 提示词
        let staticSystemPrompt, dynamicSystemPrompt;
        if (options.customSystemPrompt) {
            staticSystemPrompt = options.customSystemPrompt;
            dynamicSystemPrompt = "";
        } else {
            staticSystemPrompt = buildStaticSystemPrompt();
            dynamicSystemPrompt = buildDynamicSystemPrompt();
            this.userContextReminder = buildUserContextReminder();
        }
        this.baseSystemPrompt = dynamicSystemPrompt
            ? staticSystemPrompt + "\n\n" + dynamicSystemPrompt
            : staticSystemPrompt; 
        if (this.permissionMode === "plan") {
            this.planFilePath = this.generatePlanFilePath();
            this.systemPrompt = this.baseSystemPrompt + buildPlanModePrompt(this.planFilePath);
        } else {
            this.systemPrompt = this.baseSystemPrompt;
        }
        // 子 agent
        this.isSubAgent = options.isSubAgent || false;
    }

    get isProcessing(): boolean { 
        return this.abortController !== null; 
    };

    private confirmFn?: ((message: string) => Promise<boolean>);

    private planApprovalFn?: (
        (plan: string) => Promise<{
            choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
            feedback?: string;
        }>
    );

    // model
    private initModel(apiKey?: string): ChatDeepSeek | ChatAnthropic | ChatOpenAI | undefined {
        let model = undefined;
        switch (this.modelProvider) {
            case "deepseek":
                model = new ChatDeepSeek({
                    model: this.modelName,
                    apiKey: apiKey || process.env.DEEPSEEK_API_KEY,
                    modelKwargs: {
                        thinking: { type: this.thinking ? "enabled" : "disabled" },
                        reasoning_effort: this.reasoningEffort
                    },
                    maxRetries: MAX_RETRIES
                })
                break;
            case "anthropic":
                model = new ChatAnthropic({
                    model: this.modelName,
                    apiKey: apiKey || process.env.ANTHROPIC_API_KEY,
                    thinking: { type: this.thinking ? "adaptive" : "disabled" },
                    outputConfig: { effort: this.reasoningEffort },
                    maxRetries: MAX_RETRIES
                })
                break;
            case "openai":
                model = new ChatOpenAI({
                    model: this.modelName,
                    apiKey: apiKey || process.env.OPENAI_API_KEY,
                    reasoning: { effort: this.thinking ? this.reasoningEffort : "none" },
                    maxRetries: MAX_RETRIES
                })
                break;
        }
        return model;
    }

    // plan
    private generatePlanFilePath(): string {
        const dir = join(homedir(), ".mini-claude", "plans");
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        return join(dir, `plan-${this.sessionId}.md`);
    }
    
    setConfirmFn(fn: (message: string) => Promise<boolean>): void {
        this.confirmFn = fn;
    }

    setPlanApprovalFn(fn: (plan: string) => Promise<{
        choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
        feedback?: string;
    }>): void {
        this.planApprovalFn = fn;
    }

    saveSession(): void {
        try {
            let sessionMetaData = loadSessionMetaData(this.sessionId);
            if (!sessionMetaData) {
                sessionMetaData = {
                    id: this.sessionId,
                    cwd: process.cwd(),
                    startedAt: this.sessionStartedAt,
                    updatedAt: this.sessionStartedAt,
                    messageCount: 0
                }
                saveSessionMetaData(this.sessionId, sessionMetaData);
            }
        
            const data: SessionData[] = [];
            for (const message of this.messages) {
                data.push({
                    id: randomUUID(),
                    model: this.modelName,
                    createdAt: new Date().toISOString(),
                    message
                });
            }
            saveSession(this.sessionId, data);

            saveSessionMetaData(this.sessionId, {
                id: sessionMetaData.id,
                cwd: sessionMetaData.cwd,
                startedAt: sessionMetaData.startedAt,
                updatedAt: new Date().toISOString(),
                messageCount: this.messages.length
            })
        } catch {}
    }

    // todo
    restoreSession(): void {}

    async chat(prompt: string): Promise<void> {
        this.abortController = new AbortController();
        // chat
        this.abortController = null;

        if (!this.isSubAgent) {
            ui.printDivider();
            this.saveSession();
        }
    }

    togglePlanMode(): string { return "" }

    async compact() {}

    async runLoop(command: string) {}

    async pursueGoal(directive: string) {}

    setGoal(condition: string): string { return "" }

    showGoal() {}

    showMcp() {}

    stopLoop() {}

    stopGoal() {}

    clearHistory() {}

    abort() {}

    async close() {}
}
