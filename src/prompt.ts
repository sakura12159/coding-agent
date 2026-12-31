import os from "node:os";
import { execSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";

const INCLUDE_REGEX = /^@(\.\/[^\s]+|~\/[^\s]+|\/[^\s]+)$/gm;
const RESOLVE_INCLUDE_MAX_DEPTH = 5;
const SYSTEM_PROMPT_TEMPLATE = `You are Mini Claude Code, a lightweight coding assistant CLI.
You help with software engineering tasks using the tools available to you.

# Doing tasks
- Do not propose changes to code you haven"t read. Read files first.
- Do not create files unless necessary. Prefer editing existing files.
- Avoid over-engineering. Only make changes that were requested.

# Executing actions with care
- Prefer reversible actions. For risky or destructive ones (rm -rf, git push,
  dropping tables), confirm with the user before proceeding.

# Using your tools
- Use read_file / edit_file / list_files / grep_search instead of shell cat,
  sed, ls, grep. Reserve run_shell for actual shell operations.
- If several tool calls are independent, make them in parallel.

# Tone and style
- Keep responses short and concise. Lead with the answer.
- Reference code as file_path:line_number.`;

function getGitContext(): string {
  try {
        const opts = { encoding: "utf-8" as const, timeout: 3000, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"] };
        const branch = execSync("git rev-parse --abbrev-ref HEAD", opts).trim();
        const log = execSync("git log --oneline -5", opts).trim();
        const status = execSync("git status --short", opts).trim();
        let result = `\nGit branch: ${branch}`;
        if (log) result += `\nRecent commits:\n${log}`;
        if (status) result += `\nGit status:\n${status}`;
        return result;
    } catch {
        return "";
    }
}

export function buildStaticSystemPrompt(): string {
    return SYSTEM_PROMPT_TEMPLATE;
}

export function buildDynamicSystemPrompt(): string {
    const platform = `${os.platform} ${os.arch}`;
    const shell = process.platform === "win32"
        ? (process.env.ComSpec || "cmd.exe")
        : (process.env.SHELL || "/bin/sh");
    
    return `# Environment
Working directory: ${process.cwd()}
Platform: ${platform}
Shell: ${shell}${getGitContext()}`;
    // Shell: ${shell}${getGitContext()}${buildMemoryPromptSection()}${buildSkillDescriptions()}${buildAgentDescriptions()}`;
}

/**
 * 解析字符串内容中是否包含符合 include 语法的文件路径，用文件内容对路径进行替换，有深度限制。
 * inlude 语法包含以下三种模式：
 * @./foo.ts  相对路径
 * @/foo.ts   绝对路径
 * @~/foo.ts  相对于用户 home 文件夹的路径
 * 
 * @param content 要解析的字符串内容
 * @param basePath 当前文件所在文件夹路径
 * @param visited 访问过的文件路径，防止 include 的文件之间循环引用
 * @param depth 当前嵌套深度
 */
export function resolveInclude(
    content: string,
    basePath: string,
    visited: Set<string> = new Set(),
    depth: number = 0
): string {
    if (depth >= RESOLVE_INCLUDE_MAX_DEPTH) return content;
    return content.replace(
        INCLUDE_REGEX, 
        (_, path: string): string => {
            let resolved;
            if (path.startsWith("~/")) {  // @~/foo.ts
                resolved = join(os.homedir(), path.slice(2));
            } else if (path.startsWith("/")) {  // @/foo.ts
                resolved = path;
            } else {  // @./foo.ts
                resolved = resolve(basePath, path);
            }
            resolved = resolve(resolved);

            if (visited.has(resolved)) return `<!-- circular include: ${path} -->`;
            if (!existsSync(resolved)) return `<!-- not found ${path} -->`;
            try {
                visited.add(resolved);
                const includeContent = readFileSync(resolved, "utf-8");
                return resolveInclude(includeContent, dirname(resolved), visited, depth + 1);
            } catch (e: any) {
                return `<!-- error reading ${path} for ${e.message} -->`;
            }
        }
    );
}

/**
 * 读取当前路径下 .mini-claude/rules 中的 md 文件
 * 
 * @param dir 当前路径
 */
export function loadRules(dir: string): string {
    const fullDir = join(dir, ".claude", "rules");
    if (!existsSync(fullDir)) return "";

    const files = readdirSync(fullDir).filter(file => file.endsWith(".md")).sort();
    const contents: string[] = [];
    for (const file of files) {
        const content = readFileSync(join(fullDir, file), "utf-8");
        const resolved = resolveInclude(content, fullDir);  // 解析规则文件中的 include 内容
        contents.push(`<!-- rule: ${file} -->\n${resolved}`);
    }
    return contents.length > 0 ? "\n\n## Rules\n" + contents.join("\n\n") : "";
}

/**
 * 从当前工作路径向外层遍历搜索并加载 CLAUDE.md 文件内容到开头
 */
export function loadClaudeMd(): string {
    let dir = process.cwd();
    const contents: string[] = [];
    while (true) {
        const path = join(dir, "CLAUDE.md");
        if (existsSync(path)) {
            const content = readFileSync(path, "utf-8");
            const resolved = resolveInclude(content, dir);  // 解析 CLAUDE.md 中的 include 内容
            contents.unshift(resolved);
        }
        const parent = resolve(dir, "..");
        if (parent === dir) break;  // 无父文件夹
        dir = parent;
    }
    const rules = loadRules(process.cwd());
    const claudeMd = contents.length > 0 
        ? "\n\n# Project Instructions (CLAUDE.md)\n" + contents.join("\n\n---\n\n") 
        : "";
    return claudeMd + rules;
}

function safeRealPath(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}
/**
 * 调用 read_file 时从文件所属目录向上至当前工作目录，加载未读取的 CLAUDE.md 文件，不包括当前工作目录
 * 对于未读取的 CLAUDE.md 文件，只加载一次，防止污染上下文
 * 
 * @param filePath read_file 要读取的文件路径
 * @param visited 访问过的路径集合
 * @param cwd 可选的当前目录
 */
export function loadNestedClaudeMd(
    filePath: string,
    visited: Set<string>,
    cwd?: string
): string {
    const rootPath = safeRealPath(cwd ?? process.cwd());  // 当前目录
    const absFilePath = resolve(rootPath, filePath);  // 要读取文件的绝对路径
    let dir = dirname(absFilePath);
    const contents: string[] = [];
    while (true) {
        // 判断当前目录相对于根目录的相对路径
        const rel = relative(rootPath, dir);
        // rel === ""                   到达当前目录
        // rel === ".." || "../foo"     在当前目录上级
        // rel 为绝对路径，不在同一个盘符
        if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) break;

        const path = join(dir, "CLAUDE.md");
        try {
            if (!visited.has(path) && existsSync(path)) {
                if (statSync(path).isFile() && path !== absFilePath) {  // 防止 read_file 的目标为该 CLAUDE.md 文件
                    const content = readFileSync(path, "utf-8");
                    const resolved = resolveInclude(content, dir, new Set([path]));
                    contents.unshift(
                        `<system-reminder>\nContents of ${path}:\n\n${resolved}\n</system-reminder>`
                    );
                }
            visited.add(path);
            }
        } catch {}

        const parent = resolve(dir, "..");
        if (dir === parent) break;
        dir = parent;
    }
    return contents.join("\n\n");
}

export function buildUserContextReminder(): string {
    const date = new Date().toISOString().split("T")[0];
    const claudeMd = loadClaudeMd();
    const claudeMdSection = claudeMd ? `${claudeMd}\n` : "";
    return `<system-reminder>
As you answer the user's questions, you can use the following context:${claudeMdSection ? "\n" + claudeMdSection : ""}
# currentDate
Today's date is ${date}.

IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.
</system-reminder>`;
}

// plan 模式提示词
export function buildPlanModePrompt(planFilePath: string): string {
    return `

# Plan Mode Active

Plan mode is active. You MUST NOT make any edits (except the plan file below), run non-readonly tools, or make any changes to the system.

## Plan File: ${planFilePath}
Write your plan incrementally to this file using write_file or edit_file. This is the ONLY file you are allowed to edit.

## Workflow
1. **Explore**: Read code to understand the task. Use read_file, list_files, grep_search.
2. **Design**: Design your implementation approach. Use the agent tool with type="plan" if the task is complex.
3. **Write Plan**: Write a structured plan to the plan file including:
   - **Context**: Why this change is needed
   - **Steps**: Implementation steps with critical file paths
   - **Verification**: How to test the changes
4. **Exit**: Call exit_plan_mode when your plan is ready for user review.

IMPORTANT: When your plan is complete, you MUST call exit_plan_mode. Do NOT ask the user to approve — exit_plan_mode handles that.`;
}
