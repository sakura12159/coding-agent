import { type SessionData } from "./session.js";

export class Agent {
    private confirmFn: ((message: string) => Promise<boolean>) | undefined = undefined;
    private planApprovalFn: (
        (plan: string) => Promise<{
            choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
            feedback?: string;
        }>
    ) | undefined = undefined;
    public isProcessing: boolean = false;

    constructor(
        permissionMode: string,
        model: string,
        modelProvider: string,
        apiKey: string,
        thinking: boolean,
        maxCost?: number,
        maxTurns?: number
    ) {}

    togglePlanMode(): string { return "" }
    
    restoreSession(data: SessionData[]) {}

    async chat(prompt: string): Promise<void> {}

    async compact() {}

    async runLoop(command: string) {}

    async pursueGoal(directive: string) {}

    setConfirmFn(fn: (message: string) => Promise<boolean>): void {
        this.confirmFn = fn;
    }

    setPlanApprovalFn(fn: (plan: string) => Promise<{
        choice: "clear-and-execute" | "execute" | "manual-execute" | "keep-planning";
        feedback?: string;
    }>): void {
        this.planApprovalFn = fn;
    }

    setGoal(condition: string): string { return "" }

    showCost() {}

    showGoal() {}

    showMcp() {}

    stopLoop() {}

    stopGoal() {}

    clearHistory() {}

    abort() {}

    async close() {}
}
