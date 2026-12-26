import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import chalk from "chalk";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { AIMessage, ToolMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { type DynamicStructuredTool } from "@langchain/core/tools";
import * as ui from "./ui.js"
import { McpManager } from "./mcp.js";
import { executeTool, getTools, type PermissionMode } from "./tools.js";
import { getLatestSessionId, loadSession, loadSessionMetaData, saveSession, saveSessionMetaData, type SessionData } from "./session.js";
import { buildDynamicSystemPrompt, buildPlanModePrompt, buildStaticSystemPrompt, buildUserContextReminder } from "./prompt.js";

const MAX_RETRIES = 3;

type Message = HumanMessage | AIMessage | ToolMessage;
export type Model = ChatDeepSeek | ChatAnthropic | ChatOpenAI;
export type ModelProvider = "deepseek" | "anthropic" | "openai";
export type ReasoningEffort = "low" | "high" | "max";

function isRetryable(error: any): boolean {
    const status = error?.status || error?.statusCode;
    if ([429, 503, 529].includes(status)) return true;
    if (error?.code === "ECONNRESET" || error?.code === "ETIMEDOUT") return true;
    if (error?.message?.includes("overloaded")) return true;
    return false;
}

async function withRetry<T>(
  fn: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  maxRetries = 3
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
        try {
            return await fn(signal);
        } catch (error: any) {
            if (signal?.aborted) throw error;
            if (attempt >= maxRetries || !isRetryable(error)) throw error;
            const delay = Math.min(1000 * Math.pow(2, attempt), 30000) + Math.random() * 1000;
            const reason = error?.status ? `HTTP ${error.status}` : error?.code || "network error";
            ui.printRetry(attempt + 1, maxRetries, reason);
            await new Promise((r) => setTimeout(r, delay));
        }
    }
}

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

interface StreamResponse {
    id: string,
    content: string;
    reasoningContent?: string;
    toolCalls?: {
        id: string,
        name: string,
        args: string
    }[];
    usage?: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        cacheHitInputTokens: number;
    }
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
        this.tools = getTools();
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
     * 获取所有消息，拼接历史与增量消息列表，包括系统提示词与用户上下文注入内容
     */
    get messages(): (SystemMessage | Message)[] {
        return [new SystemMessage({ content: this.systemPrompt }), ...this.historyMessages, ...this.incrementalMessages];
    }

    /**
     * 运行状态标识
     */
    get isProcessing(): boolean { 
        return this.abortController !== null; 
    }

    /**
     * 检查历史与增量消息中是否存在 HumanMessage
     */
    get needUserContextReminder(): boolean {
        return !this.messages.some(m => m instanceof HumanMessage);
    }

    /**
     * 是否在使用 OpenAI-based @langchain/deepseek
     * 用于修复流式传输导致的 tool_call 丢失问题
     */
    get isUsingDeepSeek(): boolean {
        return ["openai", "deepseek"].includes(this.modelProvider);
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
            if (message.tool_calls) data.extra.toolCalls = message.tool_calls;
        } else if (message instanceof ToolMessage) {
            data.role = "tool";
            data.extra.toolCallId = message.tool_call_id;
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
        if (data.role === "assistant" && data.extra.toolCalls) kwargs.tool_calls = data.extra.toolCalls;
        if (data.role === "tool") kwargs.tool_call_id = data.extra.toolCallId;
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
     * 向增量列表中压入消息
     * @param params 消息参数
     */
    private appendMessage(
        params: {
            id?: string,
            role: "assistant" | "user" | "tool",
            content?: string,
            reasoningContent?: string,
            toolCallId?: string,
            toolCalls?: {
                id: string,
                name: string,
                args: string
            }[]
        }
    ): void {
        const kwargs: Record<string, any> = { 
            id: params.id || randomUUID(),
            contentBlocks: []
        };
        switch (params.role) {
            case "assistant":
                if (params.content) kwargs.contentBlocks.push({ type: "text", text: params.content });
                if (params.reasoningContent) kwargs.contentBlocks.push({ type: "reasoning", reasoning: params.reasoningContent });
                if (params.toolCalls) kwargs.tool_calls = params.toolCalls;
                this.incrementalMessages.push(new AIMessage(kwargs));
                break;
            case "user":
                if (params.content) kwargs.contentBlocks.push({ type: "text", text: params.content });
                this.incrementalMessages.push(new HumanMessage(kwargs));
                break;
            case "tool":
                if (!params.toolCallId) {
                    ui.printError("Attribute tool_call_id must exist in ToolMessage.");
                    return;
                }
                if (params.content) kwargs.contentBlocks.push({ type: "text", text: params.content });
                this.incrementalMessages.push(new ToolMessage({ tool_call_id: params.toolCallId, ...kwargs }));
                break;
        }
    }

    /**
     * 流式传输
     * @returns 流式响应
     */
    async stream(): Promise<StreamResponse> {
        return withRetry<StreamResponse>(async signal => {
            if (!this.isSubAgent) ui.startSpinner("Streaming...");
            const stream = await this.model!.stream(this.messages, { tools: this.tools, signal });
            if (!this.isSubAgent) ui.stopSpinner();

            let id: string = "";
            let content: string = "";
            let reasoningContent: string = "";
            const toolCallIdMap = new Map<string, { id: string, name: string, args: string }>();
            const toolCallChunkIndexMap = new Map<number, { id: string, name: string, args: string }>();
            const usage = {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                cacheHitInputTokens: 0
            }
            let isThinking: boolean = false;
            let preIsText: boolean = false;
            
            for await (const chunk of stream) {
                if (chunk.id) id = chunk.id;            
                for (const block of chunk.contentBlocks) {
                    switch (block.type) {
                        case "text":
                            if (!block.text) break;
                            content += block.text;
                            if (isThinking) {
                                isThinking = false;
                                if (!this.isSubAgent) ui.stopSpinner();
                            }
                            if (!preIsText && !this.isSubAgent) {
                                ui.printText("\nResponse: ", true);
                            }
                            preIsText = true;
                            if (!this.isSubAgent) ui.printText(block.text);
                            break;
                        case "reasoning":
                            if (!block.reasoning) break;
                            reasoningContent += block.reasoning;
                            preIsText = false;
                            if (!isThinking) {
                                isThinking = true;
                                if (!this.isSubAgent) {
                                    ui.startSpinner("Thinking...");
                                    ui.printText(chalk.dim("\n  [think] "), true);
                                }
                            }
                            if (!this.isSubAgent) ui.printText(chalk.dim(block.reasoning));
                            break;
                    }
                }
                // tool_call_chunk 单独处理：
                // 因 langchain 解析携带 index 的 tool_call_chunk 失败，
                // 会导致 tool call 参数被拦截
                if (chunk.tool_call_chunks) {
                    for (const tcc of chunk.tool_call_chunks) {
                        if (tcc.index !== undefined) {
                            if (!toolCallChunkIndexMap.has(tcc.index)) {
                                toolCallChunkIndexMap.set(tcc.index, { id: tcc.id || randomUUID(), name: "", args: "" });
                            }
                            if (tcc.name) toolCallChunkIndexMap.get(tcc.index)!.name = tcc.name;
                            if (tcc.args) toolCallChunkIndexMap.get(tcc.index)!.args += tcc.args;
                        } else if (tcc.id !== undefined) {
                            if (!toolCallIdMap.has(tcc.id)) {
                                toolCallIdMap.set(tcc.id, { id: tcc.id, name: "", args: "" });
                            }
                            if (tcc.name) toolCallIdMap.get(tcc.id)!.name = tcc.name;
                            if (tcc.args) toolCallIdMap.get(tcc.id)!.args += tcc.args;
                        }
                    }
                }
                if (chunk.usage_metadata) {
                    usage.inputTokens = chunk.usage_metadata.input_tokens;
                    usage.outputTokens = chunk.usage_metadata.output_tokens;
                    usage.totalTokens = chunk.usage_metadata.total_tokens;
                    usage.cacheHitInputTokens = chunk.usage_metadata.input_token_details?.cache_read || 0;
                }
            }
            if (!this.isSubAgent) ui.stopSpinner();

            const toolCalls = toolCallIdMap.values().toArray().concat(toolCallChunkIndexMap.values().toArray());
            return {
                id,
                content, 
                reasoningContent, 
                toolCalls, 
                usage 
            };
        }, this.abortController?.signal)
    };

    /**
     * 对话主函数
     * @param prompt 提示词
     */
    async chat(prompt: string): Promise<void> {
        this.abortController = new AbortController();

        // start
        this.appendMessage({ 
            role: "user", 
            content: this.needUserContextReminder && this.userContextReminder 
                ? `${this.userContextReminder}\n\n${prompt}`
                : prompt
        });
        // 轮首压缩
        await this.checkAndCompact();
        // memory prefetch
        await this.startMemoryPrefetchForTurn();
        // 对话循环
        while (true) {
            if (this.abortController.signal.aborted) break;
            // 循环开始，压缩历史
            this.runCompressionPipeline();
            // 消耗 memory
            await this.consumeMemoryPrefetchIfReady();
            // 请求模型
            const response = await this.stream();
            this.lastApiCalledAt = Date.now();
            // token 消耗追踪
            if (response.usage) {
                this.totalInputTokens += response.usage.inputTokens;
                this.totalOutputTokens += response.usage.outputTokens;
                this.totalCacheHitInputTokens += response.usage.cacheHitInputTokens;
                this.totalCacheMissInputTokens += response.usage.totalTokens - response.usage.cacheHitInputTokens;
                this.lastInputTokens = response.usage.totalTokens;
            }
            // 添加当前模型回复
            this.appendMessage({ 
                id: response.id, 
                role: "assistant", 
                content: response.content,
                reasoningContent: response.reasoningContent,
                toolCalls: response.toolCalls
            });
            // 如果没有工具调用，结束
            const toolCalls = response.toolCalls;
            if (!toolCalls || toolCalls.length === 0) {
                if (!this.isSubAgent) {
                    ui.printSpentTokens(
                        this.totalInputTokens,
                        this.totalOutputTokens,
                        this.totalCacheHitInputTokens,
                        this.totalCacheMissInputTokens
                    );
                }
                break;
            }
            // 工具执行成本控制
            this.currentTurns++;
            const budget = this.checkBudget();
            if (budget.exceeded) {
                ui.printInfo(`Budget exceeded: ${budget.reason}`);
                for (const toolCall of toolCalls) {
                    this.appendMessage({
                        role: "tool",
                        content: `Tool call not executed: ${budget.reason}`,
                        toolCallId: toolCall.id,
                    });
                }
                break;
            }
            // 执行工具之前查询权限 todo

            // 执行工具，返回工具执行结果
            if (!this.isSubAgent) ui.startSpinner("Function calling...");
            for (const tc of toolCalls) {
                ui.printText(chalk.dim(`\n  [function call] -> ${tc.name}(${tc.args})`), true);
                let args, toolResult;
                try {
                    args = JSON.parse(tc.args);
                    ui.printToolCall(tc.name, args);
                    toolResult = await executeTool(tc.name, args, this.readFileState);
                } catch (e: any) {
                    toolResult = `Tool execution failed (${e.message}).`;
                }
                ui.printToolResult(tc.name, toolResult);
                this.appendMessage({ id: tc.id, role: "tool", content: toolResult, toolCallId: tc.id });
            }
            if (!this.isSubAgent) ui.stopSpinner();
            // 处理 @langchain/deepseek 继承 @langchain/openai 流式工具结果回传丢失 reasoning_content 的问题
            if (this.isUsingDeepSeek && this.thinking) {
                for (const msg of this.incrementalMessages) {
                    if (msg instanceof AIMessage && msg.tool_calls?.length && !msg.additional_kwargs.reasoning_content) {
                        // 如果 additional_kwargs 中还没有 reasoning_content，
                        // 就从内容块中提取并回填
                        const reasoningBlock = msg.contentBlocks?.find(b => b.type === "reasoning");
                        if (reasoningBlock) msg.additional_kwargs.reasoning_content = reasoningBlock.reasoning;
                    }
                }
            }
        }
        this.abortController = null;
        if (!this.isSubAgent) {
            ui.printDivider();
            this.saveSession();
        }
    }

    // 子 agent

    // 历史压缩
    async compact() {};

    async checkAndCompact() {}

    runCompressionPipeline() {}

    // memory 提取
    async startMemoryPrefetchForTurn() {}

    async consumeMemoryPrefetchIfReady() {}

    // 成本控制
    private checkBudget(): { exceeded: boolean; reason?: string } {
        if (this.maxTurns !== undefined && this.currentTurns >= this.maxTurns) {
            return { exceeded: true, reason: `Turn limit reached (${this.currentTurns} >= ${this.maxTurns}).` };
        }
        return { exceeded: false };
    }

    togglePlanMode(): string { return "" }    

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
