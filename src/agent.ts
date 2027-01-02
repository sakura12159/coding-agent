import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import chalk from "chalk";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { AIMessage, ToolMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { type DynamicStructuredTool } from "@langchain/core/tools";
import * as ui from "./ui.js"
import { McpManager } from "./mcp.js";
import { checkPermission, CONCURRENCY_SAFE_TOOLS, executeTool, getTools, processToolResult, type PermissionMode } from "./tools.js";
import { getLatestSessionId, loadSession, loadSessionMetaData, saveSession, saveSessionMetaData, type SessionData } from "./session.js";
import { buildDynamicSystemPrompt, buildPlanModePrompt, buildStaticSystemPrompt, buildUserContextReminder } from "./prompt.js";

const MAX_RETRIES = 3;

export type Model = ChatDeepSeek | ChatAnthropic | ChatOpenAI;
export type ModelProvider = "deepseek" | "anthropic" | "openai";
export type ReasoningEffort = "low" | "high" | "max";
type Message = HumanMessage | AIMessage | ToolMessage;
type GatheredToolCall = { id: string, name: string, args: string };
type ToolCall = { id: string, toolName: string, input: Record<string, any> };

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
    toolCalls?: GatheredToolCall[];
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
    private totalTokens: number = 0;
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
    private outputBuffer: string[] = [];

    // 其他
    private readFileState: Map<string, number> = new Map();  // 文件读取时间 absPath -> mtimeMs
    private loadedNestedClaudeMd: Set<string> = new Set();  // read_file 后已加载的子目录 CLAUDE.md 文件路径

    constructor(options: AgentOptions) {
        // 命令行参数
        this.permissionMode = options.permissionMode || "default";
        this.modelName = options.modelName || "deepseek-flash";
        this.modelProvider = options.modelProvider || "deepseek";
        this.thinking = options.thinking || true;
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
            const metaData = loadSessionMetaData(options.sessionId);
            if (metaData) {
                this.sessionId = options.sessionId;
                this.sessionStartedAt = metaData.startedAt;
                this.totalTokens = metaData.tokenCount;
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
        this.model = this.initModel();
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

    private planApprovalFn?: ((plan: string) => Promise<{
        choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
        feedback?: string;
    }>);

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
     * 解析环境中的 api key
     */
    private resolveApiKey(): string {
        let apiKey: string;
        if (this.modelProvider === "anthropic" && process.env.ANTHROPIC_API_KEY) {
            apiKey = process.env.ANTHROPIC_API_KEY;
        } else if (this.modelProvider === "deepseek" && process.env.DEEPSEEK_API_KEY) {
            apiKey = process.env.DEEPSEEK_API_KEY;
        } else if (this.modelProvider === "openai" && process.env.OPENAI_API_KEY) {
            apiKey = process.env.OPENAI_API_KEY;
        } else {
            ui.printError(`Environment variable ${this.modelProvider?.toUpperCase()}_API_KEY is required.`);
            process.exit(1);
        }
        return apiKey;
    }
    /**
     * 初始化模型
     * @param apiKey 与 modelProvider 对应的环境变量中的 apikey
     * @returns langchain model
     */
    private initModel(): Model | undefined {
        let model = undefined;
        const apiKey = this.resolveApiKey();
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
    
    // 会话历史相关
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
                    messageCount: 0,
                    tokenCount: 0
                }
                saveSessionMetaData(this.sessionId, sessionMetaData);
            }
            
            // 增量会话列表转会话历史
            const sessionData: SessionData[] = [];
            for (const message of this.incrementalMessages) {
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
                    if (message.tool_calls && message.tool_calls.length > 0) data.extra.toolCalls = message.tool_calls;
                } else if (message instanceof ToolMessage) {
                    data.role = "tool";
                    data.extra.toolCallId = message.tool_call_id;
                }
                sessionData.push(data);
            }
            saveSession(this.sessionId, sessionData);

            saveSessionMetaData(this.sessionId, {
                id: sessionMetaData.id,
                cwd: sessionMetaData.cwd,
                startedAt: sessionMetaData.startedAt,
                updatedAt: new Date().toISOString(),
                messageCount: this.messages.length,
                tokenCount: sessionMetaData.tokenCount + this.totalTokens
            })
        } catch {}
    }

    /**
     * 会话历史添加到历史会话列表
     */
    private restoreSession(): void {
        try {
            const sessionData = loadSession(this.sessionId);
            for (const data of sessionData || []) {
                let content, reasoningContent;
                for (const c of data.content) {
                    switch (c.type) {
                        case "text":
                            content = c.text;
                            break;
                        case "reasoning":
                            reasoningContent = c.reasoning;
                            break;
                    }
                }
                this.appendMessage(this.historyMessages, {
                    id: data.id, 
                    role: data.role,
                    content,
                    reasoningContent,
                    toolCallId: data.extra.toolCallId,
                    toolCalls: data.extra.toolCalls
                });
            }
        } catch {}
    }

    /**
     * 创建消息
     * @param params 消息参数列表
     * @returns 创建的消息，参数不合法返回 null
     */
    private createMessage(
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
    ): Message | null {
        const kwargs: Record<string, any> = { 
            id: params.id || randomUUID(),
            contentBlocks: []
        };
        switch (params.role) {
            case "assistant":
                if (params.content) kwargs.contentBlocks.push({ type: "text", text: params.content });
                if (params.reasoningContent) kwargs.contentBlocks.push({ type: "reasoning", reasoning: params.reasoningContent });
                if (params.toolCalls) kwargs.tool_calls = params.toolCalls;
                return new AIMessage(kwargs);
            case "user":
                if (params.content) kwargs.contentBlocks.push({ type: "text", text: params.content });
                return new HumanMessage(kwargs);
            case "tool":
                if (!params.toolCallId) {
                    ui.printError("Attribute tool_call_id must exist in ToolMessage.");
                    break;
                }
                if (params.content) kwargs.contentBlocks.push({ type: "text", text: params.content });
                return new ToolMessage({ tool_call_id: params.toolCallId, ...kwargs });
        }
        return null;
    }
    /**
     * 创建并向消息列表中压入消息
     * @param messages 消息列表
     * @param params 消息参数
     */
    private appendMessage(
        messages: Message[],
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
        const message = this.createMessage(params);
        if (message !== null) messages.push(message);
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
            const toolCallIdMap = new Map<string, GatheredToolCall>();
            const toolCallChunkIndexMap = new Map<number, GatheredToolCall>();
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
                            if (!this.isSubAgent) {
                                ui.printText(block.text);
                            } else {
                                this.outputBuffer.push(block.text);
                            }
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
        this.appendMessage(this.incrementalMessages, { 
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
                this.totalTokens += response.usage.totalTokens;
            }
            // 添加当前模型回复
            this.appendMessage(this.incrementalMessages, { 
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
                        this.totalCacheMissInputTokens,
                        this.totalTokens
                    );
                }
                break;
            }
            // 工具执行成本控制
            this.currentTurns++;
            const budget = this.checkBudget();
            if (budget.exceeded) {
                ui.printInfo(`Budget exceeded (${budget.reason}).`);
                for (const toolCall of toolCalls) {
                    this.appendMessage(this.incrementalMessages, {
                        role: "tool",
                        content: `Tool call not executed (${budget.reason}).`,
                        toolCallId: toolCall.id,
                    });
                }
                break;
            }
            // 执行工具之前查询权限
            const checkedToolCalls: (ToolCall & { allowed: boolean, result?: string })[] = [];
            for (const tc of toolCalls) {
                if (this.abortController.signal.aborted) break;
                let input: Record<string, any>;
                try {
                    input = JSON.parse(tc.args);
                } catch {
                    input = {};
                }
                ui.printToolCall(tc.name, input);
                // 权限检查
                const permission = this.permissionMode === "auto"
                    ? await this.classifyToolCall(tc.name, input)
                    : checkPermission(tc.name, input, this.permissionMode, this.planFilePath || undefined);
                if (permission.action === "deny") {
                    ui.printInfo(`Denied: ${permission.message}`);
                    checkedToolCalls.push({ id: tc.id, toolName: tc.name, input, allowed: false, result: `Action denied (${permission.message}).` });
                    continue;
                }
                if (permission.action === "confirm" && permission.message) {
                    // auto 模式下 permission.message 携带的是 reason，不可 cache
                    // 其余模式下携带的是确认路径，可以放到路径白名单中
                    const cacheable = this.permissionMode !== "auto";
                    if (!cacheable || !this.confirmedPaths.has(permission.message)) {
                        const confirmed = await this.confirmCommand(permission.message);
                        if (!confirmed) {
                            checkedToolCalls.push({ id: tc.id, toolName: tc.name, input, allowed: false, result: "Action denied by the user." });
                            continue;
                        }
                        if (cacheable) this.confirmedPaths.add(permission.message);
                    }
                }
                checkedToolCalls.push({ id: tc.id, toolName: tc.name, input, allowed: true });
            }
            // 执行工具，返回工具执行结果，视情况并行执行工具
            // 按是否可并行收集连续的 tool call
            const batchedToolCalls: { concurrent: boolean, toolCalls: typeof checkedToolCalls }[] = [];
            for (const tc of checkedToolCalls) {
                const isSafe = tc.allowed && CONCURRENCY_SAFE_TOOLS.has(tc.toolName);
                if (isSafe && batchedToolCalls.length > 0 && batchedToolCalls.at(-1)?.concurrent) {
                    batchedToolCalls.at(-1)?.toolCalls.push(tc);
                } else {
                    batchedToolCalls.push({ concurrent: isSafe, toolCalls: [tc] });
                }
            }
            // 执行工具批次
            if (!this.isSubAgent) ui.startSpinner("Function calling...");
            let contextBreaked = false;
            for (const batch of batchedToolCalls) {
                if (contextBreaked || this.abortController.signal.aborted) break;
                // 可并行执行
                if (batch.concurrent) {
                    const results = await Promise.all(
                        batch.toolCalls.map(async tc => {
                            const tr = await this.executeToolCall(tc.toolName, tc.input);
                            return { tc, tr };
                        })
                    );
                    // 添加工具调用结果到消息列表中
                    for (const { tc, tr } of results) {
                        const result = processToolResult(tc.toolName, tc.input, tr, this.loadedNestedClaudeMd);
                        ui.printToolResult(tc.toolName, result);
                        this.appendMessage(this.incrementalMessages, { id: tc.id, role: "tool", content: result, toolCallId: tc.id });
                    }
                } else {  // 串行执行工具
                    for (const tc of batch.toolCalls) {
                        if (!tc.allowed) {
                            this.appendMessage(this.incrementalMessages, { id: tc.id, role: "tool", content: tc.result, toolCallId: tc.id });
                            continue;
                        }
                        let result = await this.executeToolCall(tc.toolName, tc.input);
                        result = processToolResult(tc.toolName, tc.input, result, this.loadedNestedClaudeMd);
                        ui.printToolResult(tc.toolName, result);
                        // /plan mode 下如果执行了 clear-and-execute，按需添加 userContextReminder
                        if (this.contextCleared) {
                            this.contextCleared = false;
                            this.appendMessage(this.incrementalMessages, { 
                                role: "user", 
                                content: this.needUserContextReminder && this.userContextReminder 
                                    ? `${this.userContextReminder}\n\n${prompt}`
                                    : prompt
                            });
                            contextBreaked = true;
                            break;
                        }
                        this.appendMessage(this.incrementalMessages, { id: tc.id, role: "tool", content: result, toolCallId: tc.id });
                    }
                }
            }
            this.contextCleared = false;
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

    // 工具相关
    async classifyToolCall(toolName: string, input: Record<string, any>): Promise<{ action: "allow" | "deny" | "confirm"; message?: string }> {
        return { action: "confirm" };
    }

    /**
     * 在需要人为确认执行命令时，终端中进行提示
     * @param command 待确认的命令
     * @returns 是否执行
     */
    private async confirmCommand(command: string): Promise<boolean> {
        ui.printConfirmation(command);
        // 使用外部传入的确认函数，可防止临时 readline.createInterface 关闭导致总 rl 关闭的 bug
        if (this.confirmFn) return this.confirmFn(command);
        // 降级为临时 readline
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        return new Promise(resolve => {
        rl.question(
            "  Allow? (y/n): ", 
            answer => {
                rl.close();
                resolve(answer.toLowerCase().startsWith("y"));
            });
        });
    }

    private async executeToolCall(
        toolName: string,
        input: Record<string, any>
    ): Promise<string> {
        if (toolName === "enter_plan_mode" || toolName === "exit_plan_mode") return await this.executePlanModeTool(toolName);
        if (toolName === "agent") return this.executeAgentTool(input);
        if (toolName === "skill") return this.executeSkillTool(input);
        if (toolName === "schedule_wakeup") {
            // 只有 /loop 模式下才有该工具
            if (!this.scheduleWakeUpEnabled) return "Tool schedule_wakeup is only available during /loop dynamic mode.";
            return this.executeScheduleWakeup(input);
        }
        // MCP
        if (this.mcpManager.isMcpTool(toolName)) return this.mcpManager.callTool(toolName, input);
        return await executeTool(toolName, input, this.readFileState);
    }

    togglePlanMode(): string { return "" }

    executePlanModeTool(toolName: string): string {
        return "";
    }

    executeAgentTool(input: Record<string, any>): string {
        return "";
    }

    executeSkillTool(input: Record<string, any>): string {
        return "";
    }

    executeScheduleWakeup(input: Record<string, any>): string {
        return "";
    }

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
