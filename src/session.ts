import { homedir } from "node:os";
import { join } from "node:path";

const SESSION_DIR = join(homedir(), ".mini-claude", "sessions");

interface SessionMetaData {
    id: string;
    model: string;
    cwd: string;
    startTime: string;
    messageCount: number;
}

interface SessionData {
    messages: any[];
    metadata: SessionMetaData;
}

