import os from 'node:os';
import { execSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const INCLUDE_REGEX = /^@(\.\/[^\s]+|~\/[^\s]+|\/[^\s]+)$/gm;
const RESOLVE_INCLUDE_MAX_DEPTH = 5;
const SYSTEM_PROMPT_TEMPLATE = `You are Mini Claude Code, a lightweight coding assistant CLI.
You help with software engineering tasks using the tools available to you.

# Doing tasks
- Do not propose changes to code you haven't read. Read files first.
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
        const opts = { encoding: 'utf-8' as const, timeout: 3000, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] };
        const branch = execSync('git rev-parse --abbrev-ref HEAD', opts).trim();
        const log = execSync('git log --oneline -5', opts).trim();
        const status = execSync('git status --short', opts).trim();
        let result = `\nGit branch: ${branch}`;
        if (log) result += `\nRecent commits:\n${log}`;
        if (status) result += `\nGit status:\n${status}`;
        return result;
    } catch {
        return '';
    }
}

export function buildStaticSystemPrompt(): string {
    return SYSTEM_PROMPT_TEMPLATE;
}

export function buildDynamicSystemPrompt(): string {
    const platform = `${os.platform} ${os.arch}`;
    const shell = process.platform === 'win32'
        ? (process.env.ComSpec || 'cmd.exe')
        : (process.env.SHELL || '/bin/sh');
    
    return `# Environment
Working directory: ${process.cwd()}
Platform: ${platform}
Shell: ${shell}${getGitContext()}`;
    // Shell: ${shell}${getGitContext()}${buildMemoryPromptSection()}${buildSkillDescriptions()}${buildAgentDescriptions()}`;
}

/**
 * 解析字符串内容中是否包含符合 include 语法的文件路径，用文件内容对路径进行替换，有深度限制。
 * inlude 语法包含以下三种模式：
 * @./index.ts  相对路径
 * @/index.ts   绝对路径
 * @~/index.ts  相对于用户 home 文件夹的路径
 * 
 * @param content - 要解析的字符串内容
 * @param basePath - 当前文件所在文件夹路径
 * @param visited - 访问过的文件路径，防止 include 的文件之间循环引用
 * @param depth - 当前嵌套深度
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
            if (path.startsWith('~/')) {  // @~/indeex.ts
                resolved = join(os.homedir(), path.slice(2));
            } else if (path.startsWith('/')) {  // @/index.ts
                resolved = path;
            } else {  // @./index.ts
                resolved = resolve(basePath, path);
            }
            resolved = resolve(resolved);

            if (visited.has(resolved)) return `<!-- circular include: ${path} -->`;
            if (!existsSync(resolved)) return `<!-- not found ${path} -->`;
            try {
                visited.add(resolved);
                const includeContent = readFileSync(resolved, 'utf-8');
                return resolveInclude(includeContent, dirname(resolved), visited, depth + 1);
            } catch (e: any) {
                return `<!-- error reading ${path} for ${e.message} -->`;
            }
        }
    );
}

/**
 * 读取当前路径下 .claude/rules 中的 md 文件
 * 
 * @param dir - 当前路径
*/
export function loadRules(dir: string): string {
    const fullDir = join(dir, '.claude', 'rules');
    if (!existsSync(fullDir)) return '';

    const files = readdirSync(fullDir).filter(file => file.endsWith('.md')).sort();
    const contents: string[] = [];
    for (const file of files) {
        const content = readFileSync(join(fullDir, file), 'utf-8');
        const resolved = resolveInclude(content, fullDir);  // 解析规则文件中的 include 内容
        contents.push(`<!-- rule: ${file} -->\n${resolved}`);
    }
    return contents.length > 0 ? '\n\n## Rules\n' + contents.join('\n\n') : '';
}

/**
 * 从当前工作路径向外层遍历搜索并加载 CLAUDE.md 文件内容到开头
*/
export function loadClaudeMd(): string {
    let dir = process.cwd();
    const contents: string[] = [];
    while (true) {
        const path = join(dir, 'CLAUDE.md');
        if (existsSync(path)) {
            const content = readFileSync(path, 'utf-8');
            const resolved = resolveInclude(content, dir);  // 解析 CLAUDE.md 中的 include 内容
            contents.unshift(resolved);
        }
        const parent = resolve(dir, '..');
        if (parent === dir) break;  // 无父文件夹
        dir = parent;
    }
    const rules = loadRules(process.cwd());
    const claudeMd = contents.length > 0 
        ? '\n\n# Project Instructions (CLAUDE.md)\n' + contents.join('\n\n---\n\n') 
        : '';
    return claudeMd + rules;
}
