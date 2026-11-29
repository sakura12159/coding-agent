import os from 'node:os';
import { execSync } from 'node:child_process';

const SYSTEM_PROMPT_TEMPLATE = `You are a small coding assistant CLI.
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
    // return `# Environment
    // Working directory: ${process.cwd()}
    // Platform: ${platform}
    // Shell: ${shell}${getGitContext()}${buildMemoryPromptSection()}${buildSkillDescriptions()}${buildAgentDescriptions()}`;
}

console.log(buildDynamicSystemPrompt());
