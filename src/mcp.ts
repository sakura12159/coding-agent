export class McpManager{
    isMcpTool(toolName: string): boolean {
        return false;
    }

    callTool(toolName: string, input: Record<string, any>): string {
        return "";
    }
};