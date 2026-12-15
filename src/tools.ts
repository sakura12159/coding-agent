import z from "zod";
import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tool, type DynamicStructuredTool } from "@langchain/core/tools";
import { glob } from "glob";
import { execSync } from "node:child_process";

process.loadEnvFile("../.env");
const WEB_API_KEY = process.env.TAVILY_API_KEY;

const IS_WIN = process.platform === "win32";

const LIST_FILES_NUM = 100;
const GREP_SEARCH_NUM = 100;
const GREP_SEARCH_BUFFER = 1024 * 1024;
const GREP_SEARCH_TIMEOUT_MS = 10000;
const RUN_SHELL_BUFFER = 5 * 1024 * 1024;
const RUN_SHELL_TIMEOUT_MS = 30000;
const MAX_TOOL_RESULT_CHARS = 50000;

export type PermissionMode = "default" | "plan" | "acceptEdits" | "bypassPermissions" | "dontAsk" | "auto";

interface SearchResult {
    title: string;
    url: string;
    content: string;
    publishedDate: string;
}

interface FetchResult {
    url: string;
    content: string;
}

const readFile = tool(
    (input: { filePath: string }): string => {
        try {
            const content = readFileSync(input.filePath, "utf-8");
            const res = content
                .split("\n")
                .map((line, i) => `${String(i + 1).padStart(4)} | ${line}`)
                .join("\n");
            return res;
        } catch (e: any) {
            return `Error: reading file ${input.filePath} failed for ${e.message}.`;
        }
    },
    {
        name: "read_file",
        description: "Read the content of a file. Returns the file content with line numbers.",
        schema: z.object(
            {
                filePath: z.string().describe("The path to the file to read.")
            }
        )
    }
);

const editFile = tool(
    (input: { filePath: string, oldContent: string, newContent: string }): string => {
        try {
            const content = readFileSync(input.filePath, "utf-8");
            const splittedContent = content.split(input.oldContent);
            const count = splittedContent.length - 1;
            if (count === 0) return `Error: no old string found in ${input.filePath}.`;
            if (count > 1) return `Error: ${count} old string found in ${input.filePath}, which must be unique.`

            const newContent = splittedContent.join(input.newContent);
            writeFileSync(input.filePath, newContent, "utf-8");
            return `Successfully edited ${input.filePath}`;
        } catch (e: any) {
            return `Error: editing file ${input.filePath} failed for ${e.message}.`;
        }
    }, 
    {
        name: "edit_file",
        description: "Edit a file by replacing old content with new content. The old content must exist and match exactly.",
        schema: z.object(
            {
                filePath: z.string().describe("The path to the file to edit."),
                oldContent: z.string().describe("The old string to find and replace."),
                newContent: z.string().describe("The new string to replace with.")
            }
        )
    }
);

const writeFile = tool(
    (input: { filePath: string, content: string }): string => {
        try {
            const dir = dirname(input.filePath);
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
            writeFileSync(input.filePath, input.content, "utf-8");
            return `Successfully wrote file ${input.filePath}`;
        } catch (e: any) {
            return `Error: writing file ${input.filePath} failed for ${e.message}.`;
        }
    },
    {
        name: "write_file",
        description: "Write content to a file. Creates the file if it doesn\"t exist, otherwise overwrites it.",
        schema: z.object(
            {
                filePath: z.string().describe("The path to the file to write."),
                content: z.string().describe("The content to write to the file.")
            }
        )
    }
);

const listFiles = tool(
    async (input: { pattern: string, path?: string }): Promise<string> => {
        try {
            const files = await glob(
                input.pattern,
                {
                    cwd: input.path ?? process.cwd(),
                    nodir: true,
                    ignore: ["node_modules/**", ".git/**"],
                }
            );
            if (files.length === 0) return "No files found matching the pattern.";
            return files.slice(0, LIST_FILES_NUM).join("\n") + 
                (files.length > LIST_FILES_NUM ? `\n... and ${files.length - LIST_FILES_NUM} more matches.` : "");  // 限制上下文长度
        } catch (e: any) {
            return `Error: list files with pattern ${input.pattern} failed for ${e.message}.`;
        };
    },
    {
        name: "list_files",
        description: "List files matching a glob pattern (e.g. '**/*.ts').",
        schema: z.object(
            {
                pattern: z.string().describe("Glob pattern to match files."),
                path: z.string().optional().describe("Base directory, default to cwd.")
            }
        )
    }
);

const grepSearch = tool(
    (input: { pattern: string, path?: string, include?: string }): string => {
        if (!IS_WIN) {  // linux/macOS or windows with git
            try {
                const args = ["--color=never", "--line-number", "-r"];  // 禁用颜色，启用行号
                if (input.include !== undefined) args.push(`--include=${input.include}`);
                args.push(input.pattern);
                args.push(input.path ?? ".");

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
                return `Error: grep search with pattern ${input.pattern} failed for ${e.message}.`;
            }
        } else {  // windows
            let patternRe: RegExp;
            try {
                patternRe = new RegExp(input.pattern);
            } catch (e: any) {
                return `Error: grep search with invalid regex pattern failed for ${e.message}.`;
            }

            const includeRe = input.include ? new RegExp(input.include.replace(/\*/g, ".*").replace(/\?/g, ".")) : null;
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

            read(input.path || ".");

            if (matches.length === 0) return "No matched found.";
            return matches.slice(0, GREP_SEARCH_NUM).join("\n") + 
                (matches.length > GREP_SEARCH_NUM ? `\n... and ${matches.length - GREP_SEARCH_NUM} more matches.` : "");
        }
    },
    {
        name: "grep_search",
        description: "Search for a pattern in files. Returns matching lines with file path and line number.",
        schema: z.object(
            {
                pattern: z.string().describe("The regex pattern to search for."),
                path: z.string().optional().describe("Directory or file to search in, default to current directory."),
                include: z.string().optional().describe("File glob pattern to include (e.g., '*.ts', '*.py'), default to none.")
            }
        )
    }
);

const runShell = tool(
    (input: { command: string, timeout?: number }): string => {
        try {
            const res = execSync(
                input.command,
                {
                    encoding: "utf-8",
                    maxBuffer: RUN_SHELL_BUFFER,
                    timeout: input.timeout ?? RUN_SHELL_TIMEOUT_MS,
                    stdio: ["pipe", "pipe", "pipe"],
                    shell: IS_WIN ? "powershell.exe" : "/bin/sh"
                }
            )
            return `Successfully ran shell command with ${res || "no output"}.`;
        } catch (e: any) {
            const stderr = e.stderr ? `\nStderr: ${e.stderr}.` : "";
            const stdout = e.stdout ? `\nStdout: ${e.stdout}.` : "";
            return `Error: run shell failed (exit code ${e.status})${stdout}${stderr}`
        }
    },
    {
        name: "run_shell",
        description: "Execute a shell command and return its output. Use this for running tests, installing packages, git operations, etc.",
        schema: z.object(
            {
                command: z.string().describe("The shell command to execute."),
                timeout: z.number().optional().describe("Timeout in milliseconds, default to 30000.")
            }
        )
    }
)

const webSearch = tool(
    async (input: { query: string }): Promise<string> => {
        try {
            if (WEB_API_KEY === undefined) return "Error: web api key not found.";

            const { tavily } = await import("@tavily/core");
            const client = tavily({ apiKey: WEB_API_KEY });
            const response = await client.search(
                input.query, 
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
        } catch (e: any) {
            return `Error: web search failed for ${e.message}.`;
        }
    },
    {
        name: "web_search",
        description: "Search on the web. Returns a brief summary and detailed results as text.",
        schema: z.object(
            {
                query: z.string().describe("The searching keyword.")
            }
        )
    }
);

const webFetch = tool(
    async function webFetch(input: { urls: string[], query?: string }) {
        try {
            if (WEB_API_KEY === undefined) return "Error: web api key not found.";

            const { tavily } = await import("@tavily/core");
            const client = tavily({ apiKey: WEB_API_KEY });
            const response = await client.extract(
                input.urls,
                {
                    extractDepth: "basic",
                    format: "markdown",
                    ...(input.query !== undefined && { query: input.query })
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
        } catch (e: any) {
            return `Error: web fetch failed for ${e.message}`;
        }
    },
    {
        name: "web_fetch",
        description: "Fetch a or multiple URLs. Returns the content.",
        schema: z.object(
            {
                urls: z.array(z.string()).describe("The URLs to fetch, up to 20 urls per fetch."),
                query: z.string().optional().describe("The keyword for reranking fetched results, defaults to none.")
            }
        )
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
)

const toolSearch = tool(
    (input: { query: string }) => {
        const query = input.query.toLowerCase();
        const matchingTools = deferredTools.filter(t => t.name.toLowerCase().includes(query) || t.description.toLowerCase().includes(query));

        if (matchingTools.length === 0) return "No matching deferred tools found."
        for (const t of matchingTools) activatedToolNames.add(t.name);
        return `Matching tools found: ${JSON.stringify(matchingTools.map(t => t.name).join(", "))}`;
    },
    {
        name: "tool_search",
        description: "Search for available tools by name or keyword. Returns tool names for matching deferred tools.",
        schema: z.object(
            {
                query: z.string().describe("Tool name or keywords for searching.")
            }
        )
    }
)

export const tools: DynamicStructuredTool[] = [
    readFile,
    writeFile,
    editFile,
    listFiles,
    grepSearch,
    runShell,
    webSearch,
    webFetch,
    toolSearch
]

export const deferredTools: DynamicStructuredTool[] = [
    enterPlanMode,
]

const activatedToolNames: Set<string> = new Set();
for (const t of tools) activatedToolNames.add(t.name);

export function getTools(): DynamicStructuredTool[] {
    return tools.concat(deferredTools.filter(t => activatedToolNames.has(t.name)));
}

/**
 * 根据工具名执行工具，截断过长输出
 * 
 * @param name - 工具名称
 * @param input - 工具输入
 * @param readFileState - 访问过的文件状态记录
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

    // 工具结果过长时，保留头尾并截断中间部分输出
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
