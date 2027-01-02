import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSION_DIR = join(homedir(), ".mini-claude", "sessions");

export interface SessionMetaData {
    id: string;
    cwd: string;
    startedAt: string;
    updatedAt: string;
    messageCount: number;
    tokenCount: number;
}

export interface SessionData {
    id: string;
    role: "assistant" | "user" | "tool";
    content: any;
    extra: {
        toolCallId?: string,
        toolCalls?: any
    }
    metadata: {
        model: string;
        createdAt: string;
    }
}

function ensureDir(): void {
    if (!existsSync(SESSION_DIR)) mkdirSync(SESSION_DIR, { recursive: true });
}

function parseJsonlLine(line: string): unknown {
    try { return JSON.parse(line); } catch {}
}

function isSessionData(x: unknown): x is SessionData {
    return !!x && typeof x === "object";
}

function isSessionMetaData(x: unknown): x is SessionMetaData {
    return !!x && typeof x === "object";
}

export function saveSession(id: string, data: SessionData | SessionData[]): void {
    ensureDir();
    const path = join(SESSION_DIR, `${id}.jsonl`);
    try {
        const lines = Array.isArray(data) ? data : [data];
        appendFileSync(path, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
    } catch {}
}

export function saveSessionMetaData(id: string, metaData: SessionMetaData): void {
    ensureDir();
    const path = join(SESSION_DIR, `${id}.meta.json`);
    writeFileSync(path, JSON.stringify(metaData, null, 2));
}

export function loadSession(id: string): SessionData[] | null {
    const path = join(SESSION_DIR, `${id}.jsonl`);
    if (!existsSync(path)) return null;
    try {
        const data = readFileSync(path, "utf-8");
        return data
            .split("\n")
            .map(line => line.trim())
            .filter(line => line.length > 0)
            .map(parseJsonlLine)
            .filter(isSessionData);
    } catch {
        return null;
    }
}

export function loadSessionMetaData(id: string): SessionMetaData | null {
    const path = join(SESSION_DIR, `${id}.meta.json`);
    if (!existsSync(path)) return null;
    try {
        const data = readFileSync(path, "utf-8");
        return JSON.parse(data);
    } catch {
        return null;
    }
}

export function listSessions(): SessionMetaData[] {
    ensureDir();
    const files = readdirSync(SESSION_DIR).filter(file => file.endsWith(".meta.json"));
    return files
        .map(file => { try { return loadSessionMetaData(file.slice(0, -".meta.json".length)); } catch {} })
        .filter(isSessionMetaData)
}

export function getLatestSessionId(): string | null {
    const sessions = listSessions();
    const sortedSessions = sessions.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    return sortedSessions.length === 0 ? null : sortedSessions[0]!.id;
}
