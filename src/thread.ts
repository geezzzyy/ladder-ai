import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One message in a conversation with ladder about a project. */
export interface Turn {
  at: string;
  role: "user" | "assistant";
  /** "ask" answers a question without changing files; "change" proposes a tested change. */
  kind: "ask" | "change";
  text: string;
  /** For an assistant "change" turn that passed: the saved result it produced. */
  runId?: string;
}

export interface Thread {
  id: string;
  project: string;
  turns: Turn[];
}

/** Thread ids come from callers (the CLI flag), so they are restricted to safe file-name characters. */
export function threadPath(dir: string, id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("a thread id may only contain letters, digits, - and _");
  return join(dir, `${id}.json`);
}

export function loadThread(dir: string, id: string, project: string): Thread {
  const file = threadPath(dir, id);
  if (!existsSync(file)) return { id, project, turns: [] };
  try {
    const t = JSON.parse(readFileSync(file, "utf8")) as Thread;
    // A thread belongs to one project; reusing its id elsewhere starts afresh rather than mixing code bases.
    return t.project === project && Array.isArray(t.turns) ? t : { id, project, turns: [] };
  } catch {
    return { id, project, turns: [] }; // Unreadable history is dropped, not fatal: the conversation simply restarts.
  }
}

export function saveThread(dir: string, thread: Thread): void {
  const file = threadPath(dir, thread.id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(thread, null, 2));
}

const MAX_HISTORY_CHARS = 6000;
const MAX_TURN_CHARS = 1500;

/**
 * The conversation so far, as text for the model. Newest turns are kept when
 * it grows too long: what was said last matters most for a follow-up, and an
 * unbounded history would be paid for again on every message.
 */
export function historyText(thread: Thread): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = thread.turns.length - 1; i >= 0; i--) {
    const t = thread.turns[i];
    if (!t) continue;
    const body = t.text.length > MAX_TURN_CHARS ? `${t.text.slice(0, MAX_TURN_CHARS)} […]` : t.text;
    const line = `${t.role === "user" ? "User" : "You"}: ${body}`;
    if (used + line.length > MAX_HISTORY_CHARS) break;
    lines.unshift(line);
    used += line.length;
  }
  return lines.join("\n\n");
}
