import chalk from "chalk";

const PLAN_MAX_LINES = 60;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_FRAME_INTERVAL = 80 // ms;
const FILE_DIFF_MAX_LENGTH = 40;
const TOOL_RESULT_MAX_LENGTH = 500;
const TOOL_ICONS_MAPPING: Record<string, string> = {
    read_file: "📖",
    write_file: "✏️",
    edit_file: "🔧",
    list_files: "📁",
    grep_search: "🔍",
    run_shell: "💻",
    web_search: "🌐",
    web_fetch: "⬇️",
    skill: "⚡",
    agent: "🤖",
};

export function printWelcome() {
    console.log(
        chalk.bold.cyan("\n  Mini Claude Code") + chalk.gray(" - A coding agent\n")
    );
    console.log(chalk.gray("  Type your request, or 'exit' to quit."));
    console.log(chalk.gray("  Commands: /clear /plan /cost /compact /memory /skills /mcp\n"));
}

export function printUserPrompt() {
    process.stdout.write(chalk.bold.green("\n> "));
}

export function printAssistantText(text: string) {
    process.stdout.write(text);
}

export function printDivider() {
    console.log(chalk.gray("\n  " + "─".repeat(50)));
}

export function printError(message: string) {
    console.error(chalk.red(`\n  Error: ${message}`));
}

export function printInfo(message: string) {
    console.log(chalk.cyan(`\n  ! ${message}`));
}

export function printRetry(attempt: number, max: number, reason: string) {
    console.log(
        chalk.yellow(`\n  ↻ Retry ${attempt}/${max}: ${reason}`)
    );
}

export function printConfirmation(command: string) {
    console.log(
        chalk.yellow("\n  ⚠ Dangerous command: ") + chalk.white(command)
    );
}

export function printSpentTokens(
    inputTokens: number, 
    outputTokens: number, 
    cacheHitInputTokens: number = 0,
    cacheMissInputTokens: number = 0
) {
    const cacheStr = cacheHitInputTokens ? `, ${cacheHitInputTokens} cached` : "";
    console.log(
        chalk.gray(
        `\n  Tokens: ${inputTokens} in / ${outputTokens} out${cacheStr}`
        )
    );
}

export function printPlanForApproval(plan: string) {
    console.log(chalk.cyan("\n  ━━━ Plan for Approval ━━━"));
    const lines = plan.split("\n");
    const display = lines.slice(0, PLAN_MAX_LINES);
    for (const line of display) {
        console.log(chalk.white("  " + line));
    }
    if (lines.length > PLAN_MAX_LINES) {
        console.log(chalk.gray(`  ... (${lines.length - PLAN_MAX_LINES} more lines)`));
    }
    console.log(chalk.cyan("  ━━━━━━━━━━━━━━━━━━━━━━━━\n"));
}

export function printPlanApprovalOptions() {
    console.log(chalk.yellow("  Choose an option:"));
    console.log(chalk.white("    1) Yes, clear context and execute") + chalk.gray(" — fresh start with auto-accept edits"));
    console.log(chalk.white("    2) Yes, and execute") + chalk.gray(" — keep context, auto-accept edits"));
    console.log(chalk.white("    3) Yes, manually approve edits") + chalk.gray(" — keep context, confirm each edit"));
    console.log(chalk.white("    4) No, keep planning") + chalk.gray(" — provide feedback to revise"));
}

export function printSubAgentStart(type: string, description: string) {
    console.log(
        chalk.magenta(`\n  ┌─ Sub-agent [${type}]: ${description}`)
    );
}

export function printSubAgentEnd(type: string, description: string) {
    console.log(
        chalk.magenta(`  └─ Sub-agent [${type}] completed`)
    );
}

// 旋转动画
let spinnerTimer: ReturnType<typeof setInterval> | null = null;
let spinnerFrameIdx = 0;

export function startSpinner(label: string = "Thinking") {
    if (spinnerTimer) return;

    spinnerFrameIdx = 0;
    process.stdout.write(chalk.gray(`\n  ${SPINNER_FRAMES[0]} ${label}...`));
    spinnerTimer = setInterval(() => {
            spinnerFrameIdx++;
            if (spinnerFrameIdx == SPINNER_FRAMES.length) spinnerFrameIdx = 0;
            // 光标回到行首绘制下一帧
            process.stdout.write(
                `\r${chalk.gray(`  ${SPINNER_FRAMES[spinnerFrameIdx]} ${label}...`)}`
            )
        }, 
        SPINNER_FRAME_INTERVAL
    );
}

export function stopSpinner() {
    if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = null;
        process.stdout.write("\r\x1b[K");  // 清除当前行
    }
}

function getToolIcon(name: string): string {
    return TOOL_ICONS_MAPPING[name] || "🔨";
}

function getToolSummary(name: string, input: Record<string, any>): string {
    switch (name) {
        case "read_file":
            return input.file_path;
        case "write_file":
            return input.file_path;
        case "edit_file":
            return input.file_path;
        case "list_files":
            return input.pattern;
        case "grep_search":
            return `"${input.pattern}" in ${input.path || "."}`;
        case "run_shell":
            return input.command.length > 60
                ? input.command.slice(0, 60) + "..."
                : input.command;
        case "web_search":
            return input.query;
        case "web_fetch":
            return input.urls[0] + (input.urls.length > 1 ? "..." : "");
        case "skill":
            return input.skill_name;
        case "agent":
            return `[${input.type || "general"}] ${input.description || ""}`;
        default:
            return "";
    }
}

export function printToolCall(name: string, input: Record<string, any>) {
    const icon = getToolIcon(name);
    const summary = getToolSummary(name, input);
    console.log(chalk.yellow(`\n  ${icon} ${name}`) + chalk.gray(` ${summary}`));
}

function printFileChangeResult(result: string) {
    const lines = result.split("\n");
    // 工具运行消息
    console.log(chalk.dim("  " + lines[0]));

    const contentLines = lines.slice(1);
    const displayLines = contentLines.slice(0, FILE_DIFF_MAX_LENGTH);

    for (const line of displayLines) {
        if (!line.trim()) continue;
        if (line.startsWith("@@")) {
            // Diff header
            console.log(chalk.cyan("  " + line));
        } else if (line.startsWith("- ")) {
            // 删除的行
            console.log(chalk.red("  " + line));
        } else if (line.startsWith("+ ")) {
            // 添加的行
            console.log(chalk.green("  " + line));
        } else {
            // 预览行
            console.log(chalk.dim("  " + line));
        }
    }
    if (contentLines.length > FILE_DIFF_MAX_LENGTH) {
        console.log(chalk.gray(`  ... (${contentLines.length - FILE_DIFF_MAX_LENGTH} more lines)`));
    }
}

export function printToolResult(name: string, result: string) {
    // Edit/write file 工具结果特殊显示
    if ((name === "edit_file" || name === "write_file") && !result.startsWith("Error")) {
        printFileChangeResult(result);
        return;
    }
    const truncated =
        result.length > TOOL_RESULT_MAX_LENGTH
        ? result.slice(0, TOOL_RESULT_MAX_LENGTH) + chalk.gray(`\n  ... (${result.length} chars total)`)
        : result;
    const lines = truncated.split("\n").map((l) => "  " + l);
    console.log(chalk.dim(lines.join("\n")));
}
