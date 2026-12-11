type PermissionMode = "default" | "plan" | "acceptEdits" | "bypassPermissions" | "dontAsk" | "auto";

interface ParsedArgs {
    permissionMode: PermissionMode;
    model: string;
    modelProvider: string;
    resume: boolean;
    thinking: boolean;
    sessionId: string | undefined;
    maxCost: number | undefined;
    maxTurns: number | undefined;
    prompt: string | undefined;
}

function parseArgs(): ParsedArgs {
    const args = process.argv.slice(2);
    let permissionMode: PermissionMode = "default";
    let thinking = false;
    let model = "deepseek-flash";
    let modelProvider = "deepseek";
    let resume = false;
    let maxCost: number | undefined;
    let maxTurns: number | undefined;
    let sessionId: string | undefined;
    const extra: string[] = [];

    for (let i = 0; i < args.length; i++) {
        switch (args[i]) {
            case "--yolo": 
            case "-y":                  permissionMode = "bypassPermissions";       break;
            case "--plan":              permissionMode = "plan";                    break;
            case "--accept-edits":      permissionMode = "acceptEdits";             break;
            case "--dont-ask":          permissionMode = "dontAsk";                 break;
            case "--auto":              permissionMode = "auto";                    break;
            case "--thinking":          thinking = true;                            break;
            case "--model":
            case "-m":                  model = args[++i] || model;                 break;
            case "--model-provider":
            case "-mp":                 modelProvider = args[++i] || modelProvider; break;
            case "--resume":
                resume = true;
                if (!args[i + 1]?.startsWith("--")) sessionId = args[++i];
                break;
            case "--max-cost":     
                const mc = parseFloat(args[++i] as string);
                if (!isNaN(mc)) maxCost = mc;
                break;
            case "--max-turns":
                const mt = parseInt(args[++i] as string, 10);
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
    --model, -m             Model to use (default: deepseek-flash)
    --model-provider, -mp   Provider for the model (default: deepseek)
    --resume [session-id]   Resume the specified session or the last one
    --max-cost USD          Stop when estimated cost exceeds this amount
    --max-turns N           Stop after N agentic turns
    --help, -h              Show this help

REPL commands:
    /clear                      Clear conversation history
    /plan                       Toggle plan mode (read-only <-> normal)
    /cost                       Show token usage and cost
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
    mini-claude --max-cost 0.50 --max-turns 20 "implement feature X"
    mini-claude --resume
    mini-claude  # starts interactive REPL
`
                ); 
                process.exit(0);
            default: 
                extra.push(args[i] as string);
        }
    }
    return {
        permissionMode,
        model,
        modelProvider,
        resume,
        thinking,
        sessionId,
        maxCost,
        maxTurns,
        prompt: extra.length > 0 ? extra.join(" ") : undefined
    }
}
