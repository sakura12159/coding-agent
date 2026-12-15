import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { type DynamicStructuredTool } from "@langchain/core/tools";
import { type ConfigurableModel } from "langchain/chat_models/universal";
import { McpManager } from "./mcp.js";
import { tools, type PermissionMode } from "./tools.js";
import { loadSessionMetaData, type SessionData } from "./session.js";
import { buildDynamicSystemPrompt, buildPlanModePrompt, buildStaticSystemPrompt, buildUserContextReminder } from "./prompt.js";

export type ModelProvider = "deepseek" | "anthropic" | "openai";
export type ReasoningEffort = "low" | "high" | "max";

export interface AgentOptions {
    permissionMode?: PermissionMode;
    modelName?: string;
    modelProvider?: ModelProvider;
    thinking?: boolean;
    reasoningEffort?: ReasoningEffort;
    sessionId?: string;
    maxTurns?: number;
    confirmFn?: ((message: string) => Promise<boolean>);
    // 子 agent 选项
    customSystemPrompt?: string;
    customTools?: DynamicStructuredTool[];
    isSubAgent?: boolean;
}

export class Agent {
    private model?: ConfigurableModel;
    private permissionMode: PermissionMode;
    private modelName: string;
    private modelProvider: ModelProvider;
    private thinking: boolean;
    private reasoningEffort: ReasoningEffort;
    private sessionId: string;
    private sessionCreatedAt: string;
    
    private systemPrompt: string;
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

    // plan
    private planPermissionMode: PermissionMode | null = null;
    private planFilePath: string | null = null;
    private baseSystemPrompt: string;
    private userContextReminder: string = "";
    private contextCleared: boolean = false;

    private confirmFn?: ((message: string) => Promise<boolean>);
    private planApprovalFn: (
        (plan: string) => Promise<{
            choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
            feedback?: string;
        }>
    ) | undefined = undefined;

    // 中止
    private abortController: AbortController | null = null;

    get isProcessing(): boolean { return this.abortController !== null; };

    constructor(options: AgentOptions) {
        // 命令行参数
        this.permissionMode = options.permissionMode || "default";
        this.modelName = options.modelName || "deepseek-flash";
        this.modelProvider = options.modelProvider || "deepseek";
        this.thinking = options.thinking || false;
        this.reasoningEffort = options.reasoningEffort || "high";
        if (options.sessionId) {
            const createdAt = loadSessionMetaData(options.sessionId)?.createdAt;
            if (createdAt) {
                this.sessionId = options.sessionId;
                this.sessionCreatedAt = createdAt;
            } else {
                this.sessionId = randomUUID();
                this.sessionCreatedAt = new Date().toISOString();
            }
        } else {
            this.sessionId = randomUUID();
            this.sessionCreatedAt = new Date().toISOString();
        }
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

    // model
    private resolveModelKwargs(): Record<string, any> {
        const modelKwargs: Record<string, any> = {};
        switch (this.modelProvider) {
            case "deepseek":
                modelKwargs.thinking = { type: this.thinking ? "enabled" : "disabled" };
                modelKwargs.reasoning_effort = this.reasoningEffort;
                break;
            case "anthropic":
                modelKwargs.thinking = { type: this.thinking ? "enabled" : "disabled" };
                modelKwargs.output_config = { effort: this.reasoningEffort };
                break;
            case "openai":
                if (this.thinking) {
                    modelKwargs.reasoning = { effort: this.reasoningEffort };
                } else {
                    modelKwargs.reasoning = { effort: "none" };
                }
                break;
        }
        return modelKwargs;
    }

    // plan
    private generatePlanFilePath(): string {
        const dir = join(homedir(), ".mini-claude", "plans");
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        return join(dir, `plan-${this.sessionId}.md`);
    }

    // todo
    togglePlanMode(): string { return "" }
    
    restoreSession(data: SessionData[]) {}

    async chat(prompt: string): Promise<void> {}

    async compact() {}

    async runLoop(command: string) {}

    async pursueGoal(directive: string) {}

    setConfirmFn(fn: (message: string) => Promise<boolean>): void {
        this.confirmFn = fn;
    }

    setPlanApprovalFn(fn: (plan: string) => Promise<{
        choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
        feedback?: string;
    }>): void {
        this.planApprovalFn = fn;
    }

    setGoal(condition: string): string { return "" }

    showGoal() {}

    showMcp() {}

    stopLoop() {}

    stopGoal() {}

    clearHistory() {}

    abort() {}

    async close() {}
}
