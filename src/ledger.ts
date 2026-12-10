import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AttemptRecord, ModelStats } from "./types.js";

/** Append-only JSONL: every attempt is kept, so the scoreboard can always be recomputed. */
export function appendAttempt(path: string, rec: AttemptRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(rec) + "\n");
}

export function readLedger(path: string): AttemptRecord[] {
  if (!existsSync(path)) return [];
  const records: AttemptRecord[] = [];
  let bad = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const rec = JSON.parse(line) as AttemptRecord;
      // A cost that is not a real number would poison every budget sum.
      if (typeof rec.costUsd !== "number" || !Number.isFinite(rec.costUsd)) rec.costUsd = 0;
      records.push(rec);
    } catch {
      bad += 1; // e.g. a line cut short by a power loss. One bad line must not block all runs.
    }
  }
  if (bad > 0) console.error(`warning: skipped ${bad} unreadable line(s) in ${path}`);
  return records;
}

/** UTC day, because provider daily quotas reset on UTC. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function spentToday(records: AttemptRecord[], now: Date): number {
  const day = utcDay(now);
  return records.filter((r) => r.ts.slice(0, 10) === day).reduce((s, r) => s + r.costUsd, 0);
}

export function freeOpenRouterRequestsToday(records: AttemptRecord[], now: Date): number {
  const day = utcDay(now);
  return records
    .filter((r) => r.ts.slice(0, 10) === day && r.free && r.model.startsWith("openrouter/"))
    .reduce((s, r) => s + r.requests, 0);
}

/**
 * Outcomes that say nothing about whether the model can do a coding task: the
 * provider broke, the user stopped the run, or it only answered a question
 * (nothing was checked, so there is nothing to score).
 */
const NOT_THE_MODELS_FAULT = new Set(["error", "interrupted", "quota", "answered"]);

/**
 * Stats for one model on one project. Provider errors and interruptions are
 * left out of the pass rate. Timeouts and budget stops are counted as
 * failures: a model that loops until it is cut off did not do the task.
 * A pass that changed the checks themselves is not counted as a pass.
 */
export function statsFor(records: AttemptRecord[], project: string, model: string): ModelStats {
  const all = records.filter((r) => r.project === project && r.model === model);
  const judged = all.filter((r) => !NOT_THE_MODELS_FAULT.has(r.outcome));
  // Cost averages over everything that cost money, including runs cut off at
  // the budget; leaving those out would make the dearest models look cheap.
  const costed = all.filter((r) => r.outcome !== "interrupted");
  return {
    attempts: judged.length,
    passes: judged.filter((r) => r.outcome === "passed" && r.suspect !== true).length,
    avgCostUsd: costed.length > 0 ? costed.reduce((s, r) => s + r.costUsd, 0) / costed.length : 0,
  };
}
