import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as ui from "./ui.js"
import { McpManager } from "./mcp.js";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { AIMessage, ToolMessage, HumanMessage } from "@langchain/core/messages";
import { type DynamicStructuredTool } from "@langchain/core/tools";
import { tools, type PermissionMode } from "./tools.js";
import { getLatestSessionId, loadSession, loadSessionMetaData, saveSession, saveSessionMetaData, type SessionData } from "./session.js";
import { buildDynamicSystemPrompt, buildPlanModePrompt, buildStaticSystemPrompt, buildUserContextReminder } from "./prompt.js";

const MAX_RETRIES = 5;

type Message = HumanMessage | AIMessage | ToolMessage;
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
    private historyMessages: Message[] = [];
    private incrementalMessages: Message[] = [];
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

    /**
     * 获取所有消息，拼接历史与增量消息列表，不包括系统提示词与用户上下文注入内容
     */
    get messages(): Message[] {
        return this.historyMessages.concat(this.incrementalMessages);
    }

    /**
     * 运行状态标识
     */
    get isProcessing(): boolean { 
        return this.abortController !== null; 
    };

    /**
     * 检查历史与增量消息中是否存在 HumanMessage
     */
    get needUserContextReminder(): boolean {
        return !this.messages.some(m => m instanceof HumanMessage);
    }

    private confirmFn?: ((message: string) => Promise<boolean>);

    private planApprovalFn?: (
        (plan: string) => Promise<{
            choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
            feedback?: string;
        }>
    );

    setConfirmFn(fn: (message: string) => Promise<boolean>): void {
        this.confirmFn = fn;
    }

    setPlanApprovalFn(fn: (plan: string) => Promise<{
        choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
        feedback?: string;
    }>): void {
        this.planApprovalFn = fn;
    }

    // model
    /**
     * 初始化模型
     * @param apiKey 与 modelProvider 对应的环境变量中的 apikey
     * @returns langchain model
     */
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
    
    // 会话历史恢复
    private messageToSessionData(message: Message): SessionData | null {
        const data: SessionData = {
            id: randomUUID(),
            role: "user",
            content: message.content,
            extra: {},
            metadata: {
                model: this.modelName,
                createdAt: new Date().toISOString()
            }
        }
        if (message instanceof HumanMessage) {
            data.role = "user";
        } else if (message instanceof AIMessage) {
            data.role = "assistant";
            if (message.tool_calls) data.extra.tool_calls = message.tool_calls;
        } else if (message instanceof ToolMessage) {
            data.role = "tool";
            data.extra.tool_call_id = message.tool_call_id;
        } else {
            return null;
        }
        return data;
    }

    private sessionDataToMessage(data: SessionData): Message | null {
        let Cls;
        switch (data.role) {
            case "assistant": Cls = AIMessage; break;
            case "user": Cls = HumanMessage; break;
            case "tool": Cls = ToolMessage; break;
            default: return null;
        }
        const kwargs: any = {
            id: data.id,
            context: data.content
        }
        if (data.role === "assistant" && data.extra.tool_calls) kwargs.tool_calls = data.extra.tool_calls;
        if (data.role === "tool") kwargs.tool_call_id = data.extra.tool_call_id;
        return new Cls(kwargs);
    }

    /**
     * 保存增量消息中的消息，以 append 形式写入文件
     */
    private saveSession(): void {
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
            for (const message of this.incrementalMessages) {
                const d = this.messageToSessionData(message);
                if (d) data.push(d);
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

    /**
     * 将对话历史文件中的消息存入 historyMessage 列表
     */
    private restoreSession(): void {
        try {
            const sessionData = loadSession(this.sessionId);
            if (sessionData) {
                for (const data of sessionData) {
                    const m = this.sessionDataToMessage(data);
                    if (m) this.historyMessages.push(m);
                }
            }
        } catch {}
    }

    /**
     * 对话主函数
     * @param prompt 提示词
     */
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
