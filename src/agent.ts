import { type SessionData } from "./session.js";
import { type PermissionMode } from "./tools.js";
import { McpManager } from "./mcp.js";
import { type DynamicStructuredTool } from "@langchain/core/tools";
import { type ConfigurableModel } from "langchain/chat_models/universal";

export type ModelProvider = "deepseek" | "anthropic" | "openai";
export type ReasoningEffort = "low" | "high" | "max";

export interface AgentOptions {
    permissionMode: PermissionMode;
    modelName: string;
    modelProvider: ModelProvider;
    thinking: boolean;
    reasoningEffort: ReasoningEffort;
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

    /**
     * todo
     */
    private systemPrompt: string;
    private tools: DynamicStructuredTool[] = [];

    // mcp
    private mcpManager = new McpManager();
    private mcpInitialized = false;

    // 成本控制
    private currentTurns: number = 0;
    private maxTurns?: number;

    private confirmFn?: ((message: string) => Promise<boolean>);
    private planApprovalFn: (
        (plan: string) => Promise<{
            choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
            feedback?: string;
        }>
    ) | undefined = undefined;

    // 中止
    private abortController: AbortController | null = null;

    get isProcessing(): boolean{
        return this.abortController !== null;
    };

    constructor(options: AgentOptions) {
        this.permissionMode = options.permissionMode;
        this.modelName = options.modelName;
        this.modelProvider = options.modelProvider;
        this.thinking = options.thinking;
        this.reasoningEffort = options.reasoningEffort;
    }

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
