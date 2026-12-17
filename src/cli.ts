import * as readline from "node:readline";
import { Agent, type AgentOptions, type ModelProvider, type ReasoningEffort } from "./agent.js";
import { type PermissionMode } from "./tools.js";
import { printError, printPlanApprovalOptions, printPlanForApproval, printUserPrompt, printWelcome } from "./ui.js";

interface ParsedArgs {
    permissionMode?: PermissionMode;
    modelName?: string;
    modelProvider?: ModelProvider;
    resume?: boolean;
    thinking?: boolean;
    reasoningEffort?: ReasoningEffort;
    sessionId?: string;
    maxTurns?: number;
    prompt?: string;
}

function parseArgs(): ParsedArgs {
    const args = process.argv.slice(2);
    let permissionMode: PermissionMode | undefined = undefined;
    let modelName: string | undefined = undefined;
    let modelProvider: ModelProvider | undefined = undefined;
    let thinking: boolean | undefined = undefined;
    let reasoningEffort: ReasoningEffort | undefined = undefined;
    let resume: boolean | undefined = undefined;
    let sessionId: string | undefined = undefined;
    let maxTurns: number | undefined = undefined;
    const extra: string[] = [];

    for (let i = 0; i < args.length; i++) {
        switch (args[i]) {
            case "--yolo": 
            case "-y":                  permissionMode = "bypassPermissions"; break;
            case "--plan":              permissionMode = "plan"; break;
            case "--accept-edits":      permissionMode = "acceptEdits"; break;
            case "--dont-ask":          permissionMode = "dontAsk"; break;
            case "--auto":              permissionMode = "auto"; break;
            case "--thinking":          thinking = true; break;
            case "--reasoning-effort":  reasoningEffort = args[++i] as ReasoningEffort; break;
            case "--model":
            case "-m":                  modelName = args[++i]; break;
            case "--model-provider":
            case "-mp":                 modelProvider = args[++i] as ModelProvider; break;
            case "--resume":
                resume = true;
                if (!args[i + 1].startsWith("-")) sessionId = args[++i];
                break;
            case "--max-turns":
                const mt = parseInt(args[++i], 10);
                if (!isNaN(mt)) maxTurns = mt;
                break;
            case "--help":
            case "-h":
                console.log(
`Usage: mini-claude [options] [prompt]

Options:
    --yolo, -y              Skip all confirmation prompts (bypassPermissions mode)
    --plan                  Plan mode: read-only, describe changes without executing
    --accept-edits          Auto-approve file edits, still confirm dangerous shell
    --dont-ask              Auto-deny anything needing confirmation (for CI)
    --auto                  Auto Mode: an LLM classifier judges each action instead of asking
    --thinking              Enable extended thinking (Anthropic only)
    --reasoning-effort      Reasoning effort for thinking (low/high/max, default: high)
    --model, -m             Model to use (default: deepseek-flash)
    --model-provider, -mp   Provider for the model (default: deepseek)
    --resume [session-id]   Resume the specified session or the last one
    --max-turns N           Stop after N agentic turns
    --help, -h              Show this help

REPL commands:
    /clear                      Clear conversation history
    /plan                       Toggle plan mode (read-only <-> normal)
    /cost                       Show token usage
    /compact                    Manually compact conversation
    /goal <condition>           Pursue a goal across turns until an evaluator judges it met
    /goal                       Show the active goal"s status
    /loop [interval] <prompt>   Re-run a prompt on an interval (5m/2h) or self-paced
    /memory                     List saved memories
    /skills                     List available skills
    /mcp                        List connected MCP servers and tools
    /<skill-name>               Invoke a skill (e.g. /commit "fix types")

Examples:
    mini-claude "fix the bug in src/app.ts"
    mini-claude --yolo "run all tests and fix failures"
    mini-claude --plan "how would you refactor this?"
    mini-claude --accept-edits "add error handling to api.ts"
    mini-claude --max-turns 20 "implement feature X"
    mini-claude --resume
    mini-claude  # starts interactive REPL
`
                ); 
                process.exit(0);
            default: 
                extra.push(args[i]);
        }
    }
    return {
        permissionMode,
        modelName,
        modelProvider,
        resume,
        thinking,
        reasoningEffort,
        sessionId,
        maxTurns,
        prompt: extra.length > 0 ? extra.join(" ") : undefined
    }
}

async function runRepl(agent: Agent) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    // 设置确认时的回调函数
    agent.setConfirmFn((_: string) => {
        return new Promise(resolve => {
            rl.question(
                "  Allow? (y/n): ", 
                answer => resolve(answer.toLowerCase().startsWith("y"))
            );
        });
    });

    // 设置多个选择时的回调函数
    agent.setPlanApprovalFn((plan: string) => {
        return new Promise(resolve => {
            printPlanForApproval(plan);
            printPlanApprovalOptions();

            function askChoice() {
                rl.question("  Enter choice (1-4): ", answer => {
                    const choice = answer.trim();
                    switch(choice) {
                        case "1": resolve({ choice: "clear-and-execute" }); break;
                        case "2": resolve({ choice: "execute" }); break;
                        case "3": resolve({ choice: "manual-execute" }); break;
                        case "4": 
                            rl.question(" Feedback (what to change): ", feedback => {
                                resolve({ choice: "keep-planning", feedback: feedback.trim() || undefined });
                            });
                            break;
                        default:
                            console.log("  Invalid choice, enter 1, 2, 3 or 4.");
                            askChoice();
                    }
                });
            }

            askChoice();
        });
    });

    // 每次处理一行输入
    let isStdinClosed = false;
    let isBusy = false;
    rl.on("close", () => {
        isStdinClosed = true;
        if (!isBusy) agent.close().finally(() => process.exit(0));
    });

    function askQuestion(): void {
        if (isStdinClosed) {
            agent.close().finally(() => process.exit(0));
            return;
        }

        isBusy = false;
        printUserPrompt();
        rl.once("line", async (line) => {
            isBusy = true;
            sigIntCount = 0;
            const input = line.trim();

            // 无输入
            if (!input) {
                askQuestion();
                return;
            }
            // 退出 REPL 模式
            if (input === "exit" || input === "quit") {
                console.log("\nBye!\n");
                rl.close();
                await agent.close();
                process.exit(0);
            }

            // REPL 命令
            if (input === "/clear") {
                agent.clearHistory();
                askQuestion();
                return;
            }
            if (input === "/plan") {
                agent.togglePlanMode();
                askQuestion();
                return;
            }
            if (input === "/cost") {
                // todo
                askQuestion();
                return;
            }
            if (input === "/compact") {
                try {
                    await agent.compact();
                } catch (e: any) {
                    printError(e.message);
                }
                askQuestion();
                return;
            }
            if (input === "/goal" || input.startsWith("/goal")) {
                const condition = input.slice("/goal".length).trim();
                if (!condition) {
                    agent.showGoal();
                    askQuestion();
                    return;
                } else {
                    const directive = agent.setGoal(condition);
                    try {
                        await agent.pursueGoal(directive);
                    } catch (e: any) {
                        if (e.name !== "AbortError" && !e.message.includes("aborted")) printError(e.message);
                    }
                }
                askQuestion();
                return;
            }
            if (input === "/loop" || input.startsWith("/loop")) {
                const command = input.slice("/loop".length).trim();
                try {
                    await agent.runLoop(command);
                } catch (e: any) {
                    if (e.name !== "AbortError" && !e.message.includes("aborted")) printError(e.message);
                }
                askQuestion();
                return;
            }
            if (input === "/memory") {
                askQuestion();
                return;
            }
            if (input === "/skills") {
                askQuestion();
                return;
            }
            // 读取 skills
            if (input.startsWith("/")) {
                askQuestion();
                return;
            }
            
            // 未匹配到的输入
            try {
                await agent.chat(input);
            } catch (e: any) {
                if (e.name === "AbortError" || e.message?.includes("aborted")) {
                    // 由中断处理负责
                } else {
                    printError(e.message);
                }
            }
            askQuestion();
        });
    }

    // 处理中断，如 ctrl + c
    let sigIntCount = 0;
    process.on("SIGINT", () => {
        agent.stopLoop();
        agent.stopLoop();
        if (agent.isProcessing) {
            agent.abort();
            console.log("\n  (interrupted)");
            sigIntCount = 0;
        } else {
            sigIntCount++;
            if (sigIntCount >= 2) {
                console.log("\nBye!\n");
                agent.close().finally(() => process.exit(0));
                return;
            }
            console.log("\n  Press Ctrl+C again to exit.");
            printUserPrompt();
        }
    });

    printWelcome();
    askQuestion();
}

async function main() {
    const args = parseArgs();

    let apiKey: string | null = null;
    if (args.modelProvider === "anthropic" && process.env.ANTHROPIC_API_KEY) {
        apiKey = process.env.ANTHROPIC_API_KEY;
    } else if (args.modelProvider === "deepseek" && process.env.DEEPSEEK_API_KEY) {
        apiKey = process.env.DEEPSEEK_API_KEY;
    } else if (args.modelProvider === "openai" && process.env.OPENAI_API_KEY) {
        apiKey = process.env.OPENAI_API_KEY;
    } else {
        printError(`Environment variable ${args.modelProvider?.toUpperCase()}_API_KEY is required.`);
        process.exit(1);
    }

    const options: AgentOptions = {
        permissionMode: args.permissionMode,
        modelName: args.modelName,
        modelProvider: args.modelProvider,
        apiKey,
        thinking: args.thinking,
        reasoningEffort: args.reasoningEffort,
        resume: args.resume,
        sessionId: args.sessionId,
        maxTurns: args.maxTurns
    }

    const agent = new Agent(options);

    if (args.prompt) {
        await agent.chat(args.prompt);
    } else {
        await runRepl(agent);
    }
}

main();
