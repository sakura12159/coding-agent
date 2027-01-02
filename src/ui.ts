import * as readline from "node:readline";
import chalk from "chalk";
import stringWidth from "string-width";
import sliceAnsi from 'slice-ansi';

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

let rl: readline.Interface | null = null;
let rlClosed = false;
let basePrompt = "Query: ";

// pending 行状态
let pendingLine = "";  // 当前未提交的文本
let hasRenderedPendingLine = false;  // 屏幕上是否已渲染 pending 文本行

// 旋转动画
let spinnerTimer: ReturnType<typeof setInterval> | null = null;
let spinnerFrame = 0;
let spinnerLabel = "";
let spinnerActive = false;

/**
 * 获取终端最大宽度
 */
function getTerminalMaxWidth(): number {
    return Math.max(20, process.stdout.columns ?? 80 - 1);  // 留 1 列防自动换行
}

/**
 * 光标向上移动一物理行
 */
function moveUp() {
    process.stdout.write("\x1b[1A");
}

/**
 * 清除光标所在行
 */
function clearCurrentLine() {
    process.stdout.write("\r\x1b[2K");
}

/**
 * 在光标所在行绘制旋转动画的一帧
 */
function drawSpinner() {
    if (!spinnerActive) return;
    process.stdout.write(chalk.dim(`  ${SPINNER_FRAMES[spinnerFrame]} ${spinnerLabel}`));
}

/** 
 * 清除屏幕上已渲染的 pending 内容与 spinner 行，光标回到 pending 起点 
 */
function clearRenderedPendingAndSpinnerLine() {
    if (spinnerActive) clearCurrentLine();
    if (hasRenderedPendingLine) {
        // 上移清 pending 文本行
        if (spinnerActive) moveUp();
        clearCurrentLine();
        hasRenderedPendingLine = false;
    }
}

/** 
 * 在当前光标位置渲染 pending 内容 + spinner 
 */
function renderPendingAndSpinnerLine() {
    clearRenderedPendingAndSpinnerLine();
    if (pendingLine) {
        process.stdout.write(pendingLine);
        hasRenderedPendingLine = true;
    }
    if (spinnerActive) {
        if (hasRenderedPendingLine) process.stdout.write("\n");
        drawSpinner();
    }
}

/** 
 * 固定当前 pending 行为永久输出
 */
export function fixPendingLine() {
    if (!pendingLine) return;
    clearRenderedPendingAndSpinnerLine();
    process.stdout.write(pendingLine + "\n");
    pendingLine = "";
    hasRenderedPendingLine = false;
    drawSpinner();
}

/**
 * 绑定 rl
 * @param iface rl 接口
 * @param prompt 用户提示词
 */
export function attachReadline(iface: readline.Interface, prompt?: string) {
    rl = iface;
    if (prompt) basePrompt = prompt;
    rlClosed = false;
    rl.on("close", () => rlClosed = true);
    rl.setPrompt(basePrompt);
}

/**
 * 开始定时绘制旋转动画
 * @param label 旋转动画的提示文字
 */
export function startSpinner(label: string = "") {
    if (spinnerActive) {
        // 已运行：只更新 label，不主动重画（等下次 timer 或 printAssistantText）
        spinnerLabel = label;
        return;
    }

    spinnerActive = true;
    spinnerFrame = 0;
    spinnerLabel = label;
    clearCurrentLine();
    drawSpinner();
    spinnerTimer = setInterval(() => {
        spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
        clearCurrentLine();
        drawSpinner();
    }, SPINNER_FRAME_INTERVAL);
}

/**
 * 停止绘制旋转动画
 */
export function stopSpinner() {
     fixPendingLine();  // 提交未完成的 pending 行
    if (spinnerActive) {
        clearInterval(spinnerTimer!);
        spinnerTimer = null;
        spinnerActive = false;
        clearCurrentLine();   // 清 spinner 行
    }
    // 只恢复 prompt 配置，不显示 —— 主循环的 rl.question 会显示
    if (rl && !rlClosed) rl.setPrompt(basePrompt);
}

export function printWelcome() {
    console.log(
        chalk.bold.cyan("\n  Mini Claude Code") + chalk.gray(" - A coding agent\n")
    );
    console.log(chalk.gray("  Type your request, or 'exit' to quit."));
    console.log(chalk.gray("  Commands: /clear /plan /cost /compact /memory /skills /mcp\n"));
}

export function printUserPrompt() {
    process.stdout.write("> ");
}

/**
 * 终端输出，保证旋转动画（如果有）一直在命令行的提示行
 * @param text 要输出的文字
 * @param isNewLine 是否需要另起一行输出
 */
export function printText(text: string, isNewLine: boolean = false) {
    if (isNewLine) fixPendingLine();
    if (!text) return;
    const normalized = text.replace(/\r\n?/g, "\n");  // \r\n / \r → \n
    const segments = normalized.split("\n");

    // 前 n-1 段（以 \n 结尾）：提交为历史行
    for (let i = 0; i < segments.length - 1; i++) {
        clearRenderedPendingAndSpinnerLine();
        process.stdout.write(pendingLine + segments[i] + "\n");
        pendingLine = "";
        drawSpinner();  // spinner 落到新行
    }
    
    // 最后一段：作为 pending，逐字符追加（超宽主动换行）
    clearRenderedPendingAndSpinnerLine();
    const tail = segments[segments.length - 1];
    const maxWidth = getTerminalMaxWidth();
    const fullLine = pendingLine + tail;
    if (stringWidth(fullLine) <= maxWidth) {
        // 没超宽，直接渲染
        pendingLine = fullLine;
        renderPendingAndSpinnerLine();
    } else {
        // 超宽：先提交已有的 pendingLine（如果有），再把 tail 按宽度切片
        if (pendingLine) {
            clearRenderedPendingAndSpinnerLine();
            process.stdout.write(pendingLine + "\n");
            pendingLine = "";
            drawSpinner();
        }

        let remaining = tail;
        while (stringWidth(remaining) > maxWidth) {
            const chunk = sliceAnsi(remaining, 0, maxWidth);
            if (chunk === "") {
                // 宽字符边界，退化为取一个码点
                const first = [...remaining][0];
                clearRenderedPendingAndSpinnerLine();
                process.stdout.write(first + "\n");
                remaining = remaining.slice(first.length);
            } else {
                clearRenderedPendingAndSpinnerLine();
                process.stdout.write(chunk + "\n");
                remaining = sliceAnsi(remaining, maxWidth);
            }
            drawSpinner();
        }
        pendingLine = remaining;  // 剩余部分
    }
    renderPendingAndSpinnerLine();
}

export function printDivider() {
    console.log(chalk.gray("\n" + "─".repeat(50) + "\n"));
}

export function printError(message: string) {
    printText(chalk.red(`\n  Error: ${message}`), true);
}

export function printInfo(message: string) {
    printText(chalk.cyan(`\n  ! ${message}`), true);
}

export function printRetry(attempt: number, max: number, reason: string) {
    printText(chalk.yellow(`\n  ↻ Retry ${attempt}/${max} (${reason}).`), true);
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
    cacheMissInputTokens: number = 0,
    totalTokens: number = 0
) {
    const cacheStr = cacheHitInputTokens ? `, ${cacheHitInputTokens} cached` : "";
    console.log(
        chalk.gray(`\n  Tokens: ${inputTokens} in / ${outputTokens} out${cacheStr}\n  Total tokens: ${totalTokens}`)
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
    printText(chalk.magenta(`\n  ┌─ Sub-agent [${type}]: ${description}`), true);
}

export function printSubAgentEnd(type: string, description: string) {
    printText(chalk.magenta(`  └─ Sub-agent [${type}] completed`), true);
}

function getToolIcon(name: string): string {
    return TOOL_ICONS_MAPPING[name] || "🔨";
}

function getToolSummary(name: string, input: Record<string, any>): string {
    switch (name) {
        case "read_file":
            return input.filePath;
        case "write_file":
            return input.filePath;
        case "edit_file":
            return input.filePath;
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
            return input.skillName;
        case "agent":
            return `[${input.type || "general"}] ${input.description || ""}`;
        default:
            return "";
    }
}

export function printToolCall(name: string, input: Record<string, any>) {
    const icon = getToolIcon(name);
    const summary = getToolSummary(name, input);
    printText(chalk.yellow(`\n  ${icon} ${name}`) + chalk.gray(` ${summary}`), true);
}

function printFileChangeResult(result: string) {
    const lines = result.split("\n");
    // 工具运行消息
    printText(chalk.dim("  " + lines[0]), true);

    const contentLines = lines.slice(1);
    const displayLines = contentLines.slice(0, FILE_DIFF_MAX_LENGTH);

    for (const line of displayLines) {
        if (!line.trim()) continue;
        if (line.startsWith("@@")) {
            // Diff header
            printText(chalk.cyan("  " + line), true);
        } else if (line.startsWith("- ")) {
            // 删除的行
            printText(chalk.red("  " + line), true);
        } else if (line.startsWith("+ ")) {
            // 添加的行
            printText(chalk.green("  " + line), true);
        } else {
            // 预览行
            printText(chalk.dim("  " + line), true);
        }
    }
    if (contentLines.length > FILE_DIFF_MAX_LENGTH) {
        printText(chalk.gray(`  ... (${contentLines.length - FILE_DIFF_MAX_LENGTH} more lines)`), true);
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
    const lines = truncated.split("\n").map(l => "  " + l);
    printText(chalk.dim(lines.join("\n")), true);
}
