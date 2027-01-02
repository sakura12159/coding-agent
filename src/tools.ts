import { glob } from "glob";
import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import z from "zod";
import { tool, type DynamicStructuredTool } from "@langchain/core/tools";
import { loadNestedClaudeMd } from "./prompt.js";

process.loadEnvFile("../.env");
const WEB_SEARCH_API_KEY = process.env.TAVILY_API_KEY;
const WEB_FETCH_API_KEY = process.env.TAVILY_API_KEY;

const IS_WIN = process.platform === "win32";

const LIST_FILES_NUM = 100;
const GREP_SEARCH_NUM = 100;
const GREP_SEARCH_BUFFER = 1024 * 1024;
const GREP_SEARCH_TIMEOUT_MS = 10000;
const RUN_SHELL_BUFFER = 5 * 1024 * 1024;
const RUN_SHELL_TIMEOUT_MS = 30000;
const MAX_TOOL_RESULT_CHARS = 50000;
const MAX_TOOL_RESULT_SIZE_B = 30 * 1024;
const READ_TOOLS = new Set(["read_file", "list_files", "grep_search", "web_search", "web_fetch"]);
const EDIT_TOOLS = new Set(["write_file", "edit_file"]);
// 线程安全的可并行工具
export const CONCURRENCY_SAFE_TOOLS = new Set(["read_file", "list_files", "grep_search", "web_search", "web_fetch"]);
// 具有潜在危险性的指令
const DANGEROUS_PATTERNS = [
    /\brm\s/,
    /\bgit\s+(push|reset|clean|checkout\s+\.)/,
    /\bsudo\b/,
    /\bmkfs\b/,
    /\bdd\s/,
    />\s*\/dev\//,
    /\bkill\b/,
    /\bpkill\b/,
    /\breboot\b/,
    /\bshutdown\b/,
    // Windows dangerous commands
    /\bdel\s/i,
    /\brmdir\s/i,
    /\bformat\s/i,
    /\btaskkill\s/i,
    /\bRemove-Item\s/i,
    /\bStop-Process\s/i,
];

export type PermissionMode = "default" | "plan" | "acceptEdits" | "bypassPermissions" | "dontAsk" | "auto";

// 网络搜索结果
interface SearchResult {
    title: string;
    url: string;
    content: string;
    publishedDate: string;
}
// 网络提取结果
interface FetchResult {
    url: string;
    content: string;
}
// 解析规则
interface ParsedRule {
    toolName: string;
    pattern: string | null;
}
// 工具权限规则
interface PermissionRules {
    allow: ParsedRule[];
    deny: ParsedRule[];
}

const readFileSchema = z.object({
    filePath: z.string().describe("The path to the file to read.")
});
const readFile = tool(
    (input: { filePath: string }): string => {
        try {
            const validated = readFileSchema.parse(input);
            const content = readFileSync(validated.filePath, "utf-8");
            const res = content
                .split("\n")
                .map((line, i) => `${String(i + 1).padStart(4)} | ${line}`)
                .join("\n");
            return res;
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: reading file failed (${e.message}).`;
            return `Error: reading file (${input.filePath}) failed (${e.message}).`;
        }
    },
    {
        name: "read_file",
        description: "Read the content of a file. Returns the file content with line numbers.",
        schema: readFileSchema
    }
);

const editFileSchema = z.object({
    filePath: z.string().describe("The path to the file to edit."),
    oldContent: z.string().describe("The old string to find and replace."),
    newContent: z.string().describe("The new string to replace with.")
});
const editFile = tool(
    (input: { filePath: string, oldContent: string, newContent: string }): string => {
        try {
            const validated = editFileSchema.parse(input);
            const content = readFileSync(validated.filePath, "utf-8");
            const splittedContent = content.split(validated.oldContent);
            const count = splittedContent.length - 1;
            if (count === 0) return `Error: no old string found in ${validated.filePath}.`;
            if (count > 1) return `Error: ${count} old string found in ${validated.filePath}, which must be unique.`

            const newContent = splittedContent.join(validated.newContent);
            writeFileSync(validated.filePath, newContent, "utf-8");
            return `Successfully edited ${validated.filePath}`;
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: editing file failed (${e.message}).`;
            return `Error: editing file ${input.filePath} failed (${e.message}).`;
        }
    }, 
    {
        name: "edit_file",
        description: "Edit a file by replacing old content with new content. The old content must exist and match exactly.",
        schema: editFileSchema
    }
);

const writeFileSchema = z.object({
    filePath: z.string().describe("The path to the file to write."),
    content: z.string().describe("The content to write to the file.")
});
const writeFile = tool(
    (input: { filePath: string, content: string }): string => {
        try {
            const validated = writeFileSchema.parse(input);
            const dir = dirname(validated.filePath);
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
            writeFileSync(validated.filePath, validated.content, "utf-8");
            return `Successfully wrote file ${validated.filePath}`;
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: writing file failed (${e.message}).`;
            return `Error: writing file ${input.filePath} failed (${e.message}).`;
        }
    },
    {
        name: "write_file",
        description: "Write content to a file. Creates the file if it doesn\"t exist, otherwise overwrites it.",
        schema: writeFileSchema
    }
);

const listFileSchema = z.object({
    pattern: z.string().describe("Glob pattern to match files."),
    path: z.string().optional().describe("Base directory, default to cwd.")
});
const listFiles = tool(
    async (input: { pattern: string, path?: string }): Promise<string> => {
        try {
            const validated = listFileSchema.parse(input);
            const files = await glob(
                validated.pattern,
                {
                    cwd: validated.path ?? process.cwd(),
                    nodir: true,
                    ignore: ["node_modules/**", ".git/**"],
                }
            );
            if (files.length === 0) return "No files found matching the pattern.";
            return files.slice(0, LIST_FILES_NUM).join("\n") + 
                (files.length > LIST_FILES_NUM ? `\n... and ${files.length - LIST_FILES_NUM} more matches.` : "");  // 限制上下文长度
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: listing files failed (${e.message}).`;
            return `Error: listing files with pattern ${input.pattern} failed (${e.message}).`;
        };
    },
    {
        name: "list_files",
        description: "List files matching a glob pattern (e.g. '**/*.ts').",
        schema: listFileSchema
    }
);

const grepSearchSchema = z.object({
    pattern: z.string().describe("The regex pattern to search for."),
    path: z.string().optional().describe("Directory or file to search in, default to current directory."),
    include: z.string().optional().describe("File glob pattern to include (e.g., '*.ts', '*.py'), default to none.")
});
const grepSearch = tool(
    (input: { pattern: string, path?: string, include?: string }): string => {
        try { 
            const validated = grepSearchSchema.parse(input);
            if (!IS_WIN) {  // linux/macOS or windows with git
                try {
                    const args = ["--color=never", "--line-number", "-r"];  // 禁用颜色，启用行号
                    if (validated.include !== undefined) args.push(`--include=${validated.include}`);
                    args.push(validated.pattern);
                    args.push(validated.path ?? ".");

                    const res = execSync(
                        `grep ${args.join(" ")}`,
                        {
                            encoding: "utf-8",
                            maxBuffer: GREP_SEARCH_BUFFER,
                            timeout: GREP_SEARCH_TIMEOUT_MS
                        }
                    );
                    const matches = res.split("\n").filter(Boolean);
                    return matches.slice(0, GREP_SEARCH_NUM).join("\n") + 
                        (matches.length > GREP_SEARCH_NUM ? `\n... and ${matches.length - GREP_SEARCH_NUM} more matches.` : "");
                } catch (e: any) {
                    if (e.status === 1) return "No matched found.";
                    return `Error: grep search with pattern ${validated.pattern} failed (${e.message}).`;
                }
            } else {  // windows
                let patternRe: RegExp;
                try {
                    patternRe = new RegExp(validated.pattern);
                } catch (e: any) {
                    return `Error: grep search with invalid regex pattern failed (${e.message}).`;
                }

                const includeRe = validated.include ? new RegExp(validated.include.replace(/\*/g, ".*").replace(/\?/g, ".")) : null;
                const matches: string[] = [];
                
                function read(directory: string): void {
                    let entries: string[];
                    try { entries = readdirSync(directory); } catch { return; }
                    for (const entry of entries) {
                        if (entry.startsWith(".") || entry === "node_modules") continue;
                        const fullDir = join(directory, entry);

                        let st;
                        try { st = statSync(fullDir); } catch { continue; }
                        if (st.isDirectory()) { read(fullDir); continue; } // 递归子路径
                        if (includeRe && !includeRe.test(entry)) continue;

                        // 读取文件内容
                        try {
                            const lines = readFileSync(fullDir, "utf-8").split("\n");
                            for (const [i, line] of lines.entries()) {
                                if (patternRe.test(line)) matches.push(`${fullDir}:${i + 1}:${lines[i]}`);
                            }
                        } catch {}
                    }
                }

                read(validated.path || ".");

                if (matches.length === 0) return "No matched found.";
                return matches.slice(0, GREP_SEARCH_NUM).join("\n") + 
                    (matches.length > GREP_SEARCH_NUM ? `\n... and ${matches.length - GREP_SEARCH_NUM} more matches.` : "");
            }
        }
        catch (e: any) {
            if (e instanceof z.ZodError) return `Error: greping search failed (${e.message}).`;
            return `Error: greping search with pattern ${input.pattern} failed (${e.message}).`;
        }
    },
    {
        name: "grep_search",
        description: "Search for a pattern in files. Returns matching lines with file path and line number.",
        schema: grepSearchSchema
    }
);

const runShellSchema = z.object({
    command: z.string().describe("The shell command to execute."),
    timeout: z.number().optional().describe("Timeout in milliseconds, default to 30000.")
});
const runShell = tool(
    (input: { command: string, timeout?: number }): string => {
        try {
            const validated = runShellSchema.parse(input);
            const res = execSync(
                validated.command,
                {
                    encoding: "utf-8",
                    maxBuffer: RUN_SHELL_BUFFER,
                    timeout: validated.timeout ?? RUN_SHELL_TIMEOUT_MS,
                    stdio: ["pipe", "pipe", "pipe"],
                    shell: IS_WIN ? "powershell.exe" : "/bin/sh"
                }
            )
            return res || "No output";
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: running shell failed (${e.message}).`;
            const stderr = e.stderr ? `\nStderr: ${e.stderr}.` : "";
            const stdout = e.stdout ? `\nStdout: ${e.stdout}.` : "";
            return `Error: run shell with command ${input.command} failed (exit code ${e.status})${stdout}${stderr}`
        }
    },
    {
        name: "run_shell",
        description: "Execute a shell command and return its output. Use this for running tests, installing packages, git operations, etc.",
        schema: runShellSchema
    }
);

const webSearchSchema = z.object({
    query: z.string().describe("The searching keyword.")
});
const webSearch = tool(
    async (input: { query: string }): Promise<string> => {
        try {
            if (WEB_SEARCH_API_KEY === undefined) return "Error: WEB_SEARCH_API_KEY is undefined.";

            const validated = webSearchSchema.parse(input);
            if (WEB_SEARCH_API_KEY.startsWith("tvly-")) {
                const { tavily } = await import("@tavily/core");
                const client = tavily({ apiKey: WEB_SEARCH_API_KEY });
                const response = await client.search(
                    validated.query, 
                    {
                        searchDepth: "basic",
                        maxResults: 10,
                        includeAnswer: true,
                        includePublishedDate: true
                    }
                );

                const res: { summary: string, results: SearchResult[] } = {
                    summary: response.answer ?? "No summary.", 
                    results: []
                };
                for (const result of response.results) {
                    res.results.push(
                        {
                            title: result.title,
                            url: result.url,
                            content: result.content,
                            publishedDate: result.publishedDate ?? "No exact date."
                        }
                    );
                };
                return JSON.stringify(res);
            } else {
                return "Error: invalid WEB_SEARCH_API_KEY.";
            }
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: web searching failed (${e.message}).`;
            return `Error: web searching with query ${input.query} failed (${e.message}).`;
        }
    },
    {
        name: "web_search",
        description: "Search on the web. Returns a brief summary and detailed results as text.",
        schema: webSearchSchema
    }
);

const webFetchSchema = z.object({
    urls: z.array(z.string()).describe("The URLs to fetch, up to 20 urls per fetch."),
    query: z.string().optional().describe("The keyword for reranking fetched results, defaults to none.")
});
const webFetch = tool(
    async (input: { urls: string[], query?: string }): Promise<string> => {
        try {
            if (WEB_FETCH_API_KEY === undefined) return "Error: WEB_FETCH_API_KEY is undefined.";

            const validated = webFetchSchema.parse(input);
            if (WEB_FETCH_API_KEY.startsWith("tvly-")) {
                const { tavily } = await import("@tavily/core");
                const client = tavily({ apiKey: WEB_FETCH_API_KEY });
                const response = await client.extract(
                    validated.urls,
                    {
                        extractDepth: "basic",
                        format: "markdown",
                        ...(validated.query !== undefined && { query: validated.query })
                    }
                )
                const res: FetchResult[] = [];
                for (const result of response.results) {
                    res.push(
                        {
                            url: result.url,
                            content: result.rawContent
                        }
                    )
                }
                for (const result of response.failedResults) {
                    res.push(
                        {
                            url: result.url,
                            content: `Error (${result.error})`
                        }
                    )
                }
                return JSON.stringify(res);
            } else {
                return "Error: invalid WEB_FETCH_API_KEY.";
            }
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: web fetching failed for ${e.message}`;
            return `Error: web fetching with url(s): ${input.urls.join("\n")} failed for ${e.message}`;
        }
    },
    {
        name: "web_fetch",
        description: "Fetch a or multiple URLs. Returns the content.",
        schema: webFetchSchema
    }
);

const skillSchema = z.object({
    skillName: z.string().describe("The name of the skill to invoke"),
    args: z.string().optional().describe("Optional arguments to pass to the skill")
});
const skill = tool(
    (input: { skillName: string, args?: string }) => {
    },
    {
        name: "skill",
        description: "Invoke a registered skill by name. Skills are prompt templates loaded from .mini-claude/skills/. Returns the skill's resolved prompt to follow.",
        schema: skillSchema
    }
);

const agentSchema = z.object({
    description: z.string().describe("Short (3-5 word) description of the sub-agent's task"),
    prompt: z.string().describe("Detailed task instructions for the sub-agent"),
    type: z.enum(["explore", "plan", "general"]).optional().default("general").describe("Agent type: explore (read-only), plan (planning), general (full tools). Default: general")
});
const agent = tool(
    (input: { description: string, prompt: string, type?: "explore" | "plan" | "general" }) => {
    },
    {
        name: "agent",
        description: "Launch a sub-agent to handle a task autonomously. Sub-agents have isolated context and return their result. Types: 'explore' (read-only, fast search), 'plan' (read-only, structured planning), 'general' (full tools).",
        schema: agentSchema
    }
);

const enterPlanMode = tool(
    (input: {}) => {},
    {
        name: "enter_plan_mode",
        description: "Enter plan mode to switch to a read-only planning phase.",
        schema: z.object({}),
        extras: { defer_loading: true }
    }
);

const exitPlanMode = tool(
    (input: {}) => {},
    {
        name: "exit_plan_mode",
        description: "Exit plan mode after you have finished writing your plan to the plan file. The user will review and approve the plan before you proceed with implementation.",
        schema: z.object({}),
        extras: { defer_loading: true }
    }
);

const toolSearchSchema = z.object({
    query: z.string().describe("Tool name or keywords for searching.")
});
const toolSearch = tool(
    (input: { query: string }) => {
        try {
            const validated = toolSearchSchema.parse(input);
            const query = validated.query.toLowerCase();
            const matchingTools = deferredTools.filter(t => t.name.toLowerCase().includes(query) || t.description.toLowerCase().includes(query));

            if (matchingTools.length === 0) return "Error: no matching tools."
            for (const t of matchingTools) activatedToolNames.add(t.name);
            return JSON.stringify(matchingTools.map(t => t.name).join(", "));
        } catch (e: any) {
            if (e instanceof z.ZodError) return `Error: tool searching failed (${e.message}).`;
            return `Error: tool searching with query ${input.query} failed (${e.message}).`
        }
    },
    {
        name: "tool_search",
        description: "Search for available tools by name or keyword. Returns tool names for matching deferred tools.",
        schema: toolSearchSchema
    }
);

const tools: DynamicStructuredTool[] = [
    readFile,
    writeFile,
    editFile,
    listFiles,
    grepSearch,
    runShell,
    webSearch,
    webFetch,
    toolSearch
];

export const deferredTools: DynamicStructuredTool[] = [
    enterPlanMode,
    exitPlanMode
];

const activatedToolNames: Set<string> = new Set();
for (const t of tools) activatedToolNames.add(t.name);

/**
 * 工具结果过长时，保留头尾并截断中间部分输出
 * @param result 工具调用结果
 * @returns 按 MAX_TOOL_RESULT_CHARS 中部截断的工具调用结果
 */
function truncateToolResult(result: string): string {
    if (result.length > MAX_TOOL_RESULT_CHARS) {
        const keepCnt = Math.floor((MAX_TOOL_RESULT_CHARS - 60) / 2);
        result = (
            result.slice(0, keepCnt) + 
            "\n\n[... truncated " + 
            (result.length - keepCnt * 2) + 
            " chars ...]\n\n" + 
            result.slice(-keepCnt)
        );
    }
    return result;
}

/**
 * 将较大的工具调用结果写入文件进行持久化
 * @param toolName 工具名称
 * @param result 工具调用结果
 * @returns 截断的工具调用结果
 */
function persistToolResult(toolName: string, result: string): string {
    if (Buffer.byteLength(result) <= MAX_TOOL_RESULT_SIZE_B) return result;

    const dir = join(homedir(), ".mini-claude", "tool-results");
    mkdirSync(dir, { recursive: true });
    // 时间戳加 uuid 防止并行执行的工具结果相互覆盖
    const filename = `${Date.now()}-${randomUUID()}-${toolName}.txt`;
    const filepath = join(dir, filename);
    writeFileSync(filepath, result);

    const lines = result.split("\n");
    const preview = lines.slice(0, 200).join("\n");
    const sizeKB = (Buffer.byteLength(result) / 1024).toFixed(1);
    // 持久化后截断
    return truncateToolResult(`[Result too large (${sizeKB} KB, ${lines.length} lines). Full output saved to ${filepath}. You can use read_file to see the full result.]\n\nPreview (first 200 lines):\n${preview}`);
}

/**
 * 处理工具调用结果
 * @param toolName 工具名称
 * @param input 工具输入
 * @param toolResult 工具调用结果
 * @param loadedNestedClaudeMd 加载过的 CLAUDE.md 文件路径集合
 * @returns 处理后的工具调用结果
 */
export function processToolResult(
    toolName: string,
    input: Record<string, any>,
    toolResult: string,
    loadedNestedClaudeMd: Set<string> = new Set()
): string {
    const result = persistToolResult(toolName, toolResult);
    if (toolName === "read_file" && !toolResult.startsWith("Error") && typeof input.filePath === "string") {
        const nested = loadNestedClaudeMd(input.filePath, loadedNestedClaudeMd);
        if (nested) return `${result}\n\n${nested}`;
    }
    return result;
}

export function getTools(): DynamicStructuredTool[] {
    return tools.concat(deferredTools.filter(t => activatedToolNames.has(t.name)));
};

/**
 * 根据工具名执行工具，截断过长输出
 * 
 * @param name 工具名称
 * @param input 工具输入
 * @param readFileState 访问过的文件状态记录
*/
export async function executeTool(
    name: string, 
    input: Record<string, any>,
    readFileState?: Map<string, number>
): Promise<string> {
    let result: string;
    switch (name) {
        case "read_file": {
            result = await readFile.invoke(input as { filePath: string });
            if (readFileState && !result.startsWith("Error")) {
                // 记录读取过的文件的修改时间
                const absPath = resolve(input.filePath);
                try { readFileState.set(absPath, statSync(absPath).mtimeMs) } catch {};
            }
            break;
        }
        case "write_file": {
            const absPath = resolve(input.filePath);
            if (readFileState && existsSync(absPath)) {
                if (readFileState.has(absPath)) return "Error: you must read the file before writing."
                if (readFileState.get(absPath) !== statSync(absPath).mtimeMs) return "Error: this file was modified since last read, read it again."
            }

            result = await writeFile.invoke(input as { filePath: string, content: string });
            if (readFileState && !result.startsWith("Error")) try { readFileState.set(absPath, statSync(absPath).mtimeMs) } catch {};
            break;
        }
        case "edit_file": {
            const absPath = resolve(input.filePath);
            if (readFileState && existsSync(absPath)) {
                if (readFileState.has(absPath)) return "Error: you must read the file before editing."
                if (readFileState.get(absPath) !== statSync(absPath).mtimeMs) return "Error: this file was modified since last read, read it again."
            }

            result = await editFile.invoke(input as { filePath: string, oldContent: string, newContent: string });
            if (readFileState && execSync(absPath) && !result.startsWith("Error")) try { readFileState.set(absPath, statSync(absPath).mtimeMs) } catch {};
            break;
        }
        case "list_files": {
            result = await listFiles.invoke(input as { pattern: string, path?: string });
            break;
        }
        case "grep_search": {
            result = await grepSearch.invoke(input as { pattern: string; path?: string; include?: string });
            break;
        }
        case "run_shell": {
            result = await runShell.invoke(input as { command: string; timeout?: number });
            break;
        }
        case "web_search": {
            result = await webSearch.invoke(input as { query: string });
            break;
        }
        case "web_fetch": {
            result = await webFetch.invoke(input as { urls: string[], query?: string });
            break;
        }
        default: result = `Error: unknown tool named ${name}.`;
    }

    return truncateToolResult(result);
}

// 用户规则与工具权限
let cachedRules: PermissionRules | null = null;

/**
 * 当前命令是否存在潜在危险
 */
export function isDangerous(command: string): boolean {
    return DANGEROUS_PATTERNS.some(p => p.test(command));
}

/**
 * 解析 settings.json 中的规则内容
 * @param rule 规则字符串
 * @returns 解析的规则
 */
function parseRule(rule: string): ParsedRule {
    const match = rule.match(/^([a-z_]+)\((.+)\)$/);
    if (match) {
        return { toolName: match[1], pattern: match[2] };
    }
    return { toolName: rule, pattern: null };
}

function loadSettings(filePath: string): any {
    if (!existsSync(filePath)) return null;
    try {
        return JSON.parse(readFileSync(filePath, "utf-8"));
    } catch { return null; }
}

/**
 * 加载配置文件中的工具权限
 * @returns 工具权限设置
 */
export function loadPermissionRules(): PermissionRules {
    if (cachedRules) return cachedRules;

    const allow: ParsedRule[] = [];
    const deny: ParsedRule[] = [];

    // 加载用户总配置 (~/.mini-claude/settings.json)
    const userSettings = loadSettings(join(homedir(), ".mini-claude", "settings.json"));
    // 加载当前工作目录下的项目配置 (.mini-claude/settings.json)
    const projectSettings = loadSettings(join(process.cwd(), ".mini-claude", "settings.json"));

    for (const settings of [userSettings, projectSettings]) {
    if (!settings?.permissions) continue;
    if (Array.isArray(settings.permissions.allow)) {
        for (const r of settings.permissions.allow) allow.push(parseRule(r));
    }
    if (Array.isArray(settings.permissions.deny)) {
        for (const r of settings.permissions.deny) deny.push(parseRule(r));
    }
}

    cachedRules = { allow, deny };
    return cachedRules;
}

/**
 * 检查工具名与输入是否与规则相匹配
 * @param rule 规则
 * @param toolName 工具名
 * @param input 工具输入
 * @returns 是否匹配
 */
function matchesRule(rule: ParsedRule, toolName: string, input: Record<string, any>): boolean {
    if (rule.toolName !== toolName) return false;
    if (!rule.pattern) return true; // 对工具输入没有要求

    // 取待匹配的值
    let value = "";
    if (toolName === "run_shell") value = input.command || "";
    else if (input.filePath) value = input.filePath;
    else return true;

    const pattern = rule.pattern;
    // 后缀为 * 的 pattern 作为前缀匹配
    if (pattern.endsWith("*")) {
        return value.startsWith(pattern.slice(0, -1));
    }
    return value === pattern;
}

/**
 * 根据规则检查工具权限
 * @param toolName 工具名 
 * @param input 工具输入
 * @returns 工具权限
 */
function checkPermissionRules(
    toolName: string,
    input: Record<string, any>
): "allow" | "deny" | null {
    const rules = loadPermissionRules();
    // 先匹配 deny 的工具列表
    if (rules.deny.some(rule => matchesRule(rule, toolName, input))) return "deny";
    // 再匹配 allow 的工具列表
    if (rules.allow.some(rule => matchesRule(rule, toolName, input))) return "allow";
    return null;
}

/**
 * 工具权限检查，结合了 settings.json 中的 rule 和 permission mode
 * @param toolName 工具名称
 * @param input 工具输入
 * @param mode permission mode
 * @param planFilePath plan 模式的文件路径
 * @returns 工具权限，confirm 需要用户确认
 */
export function checkPermission(
    toolName: string,
    input: Record<string, any>,
    mode: PermissionMode = "default",
    planFilePath?: string
): { action: "allow" | "deny" | "confirm"; message?: string } {
    // 先检查 settings.json 中的 rule 规定
    // deny 优先级最高
    const ruleResult = checkPermissionRules(toolName, input);
    if (ruleResult === "deny") {
        return { action: "deny", message: `Denied by permission rule for ${toolName}` };
    }

    // plan mode 下，只有 plan file 可更改，shell 命令会被拒绝
    if (mode === "plan") {
        if (EDIT_TOOLS.has(toolName)) {
            if (planFilePath && input.filePath === planFilePath) {
                return { action: "allow" };
            }
            return { action: "deny", message: `Blocked in plan mode: ${toolName}` };
        }
        if (toolName === "run_shell") {
            return { action: "deny", message: "Shell commands blocked in plan mode" };
        }
    }

    // - bypassPermissions mode 下
    // - 已经 allow 的工具
    // - 只读工具
    // - plan mode 相关工具
    // - acceptEdits mode 下文件更改类工具
    // 跳过用户 confirm
    if (mode === "bypassPermissions" 
        || ruleResult === "allow"
        || READ_TOOLS.has(toolName)
        || toolName === "enter_plan_mode" 
        || toolName === "exit_plan_mode"
        || mode === "acceptEdits" && EDIT_TOOLS.has(toolName)) return { action: "allow" };

    // 确定需要用户 confirm 的情况
    let needsConfirm = false;
    let confirmMessage = "";
    if (toolName === "run_shell" && isDangerous(input.command)) {
        needsConfirm = true;
        confirmMessage = input.command;
    } else if (toolName === "write_file" && !existsSync(input.filePath)) {
        needsConfirm = true;
        confirmMessage = `write new file: ${input.file_path}`;
    } else if (toolName === "edit_file" && !existsSync(input.filePath)) {
        needsConfirm = true;
        confirmMessage = `edit non-existent file: ${input.filePath}`;
    }
    if (needsConfirm) {
        // dontAsk mode 下自动 deny 需要用户 confirm 的情况
        if (mode === "dontAsk") {
            return { action: "deny", message: `Auto-denied (dontAsk mode): ${confirmMessage}` };
        }
        return { action: "confirm", message: confirmMessage };
    }

    return { action: "allow" };
}
