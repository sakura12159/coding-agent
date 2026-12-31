export class McpManager{
    isMcpTool(toolName: string): boolean {
        return true;
    }

    callTool(toolName: string, input: Record<string, any>): string {
        return "";
    }
};