import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * A project's conversation as the web app shows it, kept on the machine that
 * runs ladder. Nothing of it is stored in the browser, so a shared phone
 * holds no one's work, and any paired device sees the same conversation.
 *
 * Run events are folded into a turn as they arrive; the events themselves
 * are not kept, however long or talkative a run is.
 */

export type Mode = "run" | "ask" | "plan" | "picture";

export interface Try {
  model: string;
  outcome: string;
  seconds: number;
  costUsd: number;
}

export interface FeedTurn {
  id: string;
  at: string;
  mode: Mode;
  photo: boolean;
  task: string;
  status: "working" | "done" | "failed" | "stopped" | "error";
  /** While working: what is happening now, in a few words. */
  stage: string;
  /** The reply, in words for the person. */
  text: string;
  notes: string[];
  /** The change this produced, as the browser may see it. */
  result?: Record<string, unknown>;
  pictures?: { id: string; count: number; used: Record<string, string> };
  /** The person's own picture, added rather than made here. */
  own?: boolean;
  /** Pictures in the project that were sent along with this message. */
  attached?: string[];
  tries: Try[];
  spentUsd: number;
  seconds: number;
}

const MAX_TURNS = 200;
const MAX_TEXT = 20_000;
const BEGIN: Record<Mode, string> = { run: "Building it", ask: "Reading your project", plan: "Working out a plan", picture: "Drawing" };

export function newTurn(id: string, mode: Mode, photo: boolean, task: string, at: Date): FeedTurn {
  return { id, at: at.toISOString(), mode, photo, task, status: "working", stage: "Starting", text: "", notes: [], tries: [], spentUsd: 0, seconds: 0 };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Folds one event from a run into its turn. `result` is the saved change with this machine's folders already left out. */
export function advance(t: FeedTurn, e: Record<string, unknown>, now: Date, result?: Record<string, unknown>): void {
  const end = (status: FeedTurn["status"], text: string): void => {
    t.status = status;
    t.stage = "";
    t.text = text.slice(0, MAX_TEXT);
    t.spentUsd = num(e.spentUsd) || t.spentUsd;
    t.seconds = Math.max(0, Math.round((now.getTime() - Date.parse(t.at)) / 1000));
  };
  const stopped = e.interrupted === true;
  switch (e.type) {
    case "note": if (t.notes.length < 5) t.notes.push(str(e.text).replace(/^note:\s*/i, "").slice(0, 300)); break;
    case "baseline": t.stage = "Checking your project first"; break;
    case "attempt_start": t.stage = t.tries.length === 0 ? (t.photo ? "Making your photos" : BEGIN[t.mode]) : "That one got stuck or failed. Trying another model"; break;
    case "progress": if (e.phase === "checking") t.stage = "Checking that it works"; else if (num(e.round) > 1) t.stage = "Found a problem. Fixing it"; break;
    case "round_failed": t.stage = "Found a problem. Fixing it"; break;
    case "attempt_end": if (t.tries.length < 20) t.tries.push({ model: str(e.model), outcome: str(e.outcome), seconds: num(e.seconds), costUsd: num(e.costUsd) }); break;
    case "result":
      if (result) t.result = result;
      if (stopped) end("stopped", "Stopped. Your project was not changed.");
      else if (e.passed === true) end("done", str(result?.summary) || "Done.");
      else end("failed", "I could not get that working, so your project was not changed. Try asking for a smaller step.");
      break;
    case "answer":
      if (stopped) end("stopped", "Stopped.");
      else if (e.answered === true) end("done", str(e.text));
      else end("failed", "No model could answer that just now. Try again in a minute.");
      break;
    case "pictures":
      if (e.made === true && typeof e.id === "string") { t.pictures = { id: e.id, count: num(e.count), used: {} }; end("done", "Tap the one you want."); }
      else end(stopped ? "stopped" : "failed", stopped ? "Stopped." : "I could not make that picture. Try describing it another way.");
      break;
    case "error":
      end("error", e.baseline === true ? "Your project fails its own checks before any change, so nothing was started and nothing was spent." : str(e.message) || "Something went wrong.");
      break;
  }
}

/** True once a turn has reached its end. */
export const settled = (t: FeedTurn): boolean => t.status !== "working";

export class Feeds {
  private readonly open = new Map<string, FeedTurn[]>();

  /** `dir` left out: kept only while running (for tests). */
  constructor(private readonly dir?: string) {}

  turns(project: string): FeedTurn[] {
    let turns = this.open.get(project);
    if (turns) return turns;
    turns = [];
    if (this.dir !== undefined && existsSync(join(this.dir, `${project}.json`))) {
      try {
        const kept = JSON.parse(readFileSync(join(this.dir, `${project}.json`), "utf8")) as unknown;
        if (Array.isArray(kept)) turns = kept as FeedTurn[];
      } catch {
        // An unreadable file loses the words of the conversation, not the project.
      }
      // A turn still marked as working belongs to a server that has since stopped.
      for (const t of turns) if (!settled(t)) { t.status = "stopped"; t.stage = ""; t.text = "This was interrupted when Ladder AI was restarted."; }
    }
    this.open.set(project, turns);
    return turns;
  }

  /** Drops a project's conversation for good, for when the project itself is deleted. */
  forget(project: string): void {
    this.open.delete(project);
    if (this.dir !== undefined) rmSync(join(this.dir, `${project}.json`), { force: true });
  }

  add(project: string, turn: FeedTurn): void {
    const turns = this.turns(project);
    turns.push(turn);
    if (turns.length > MAX_TURNS) turns.splice(0, turns.length - MAX_TURNS);
    this.save(project);
  }

  save(project: string): void {
    if (this.dir === undefined) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.dir, `${project}.json`), JSON.stringify(this.turns(project)), { mode: 0o600 });
    } catch (err) {
      process.stderr.write(`warning: could not save the conversation for ${project} (${err instanceof Error ? err.message : String(err)}).\n`);
    }
  }
}
