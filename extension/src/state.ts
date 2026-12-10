/**
 * The panel's state and how run events change it. Kept free of any editor
 * API so it can be tested directly; the webview only draws what is here.
 */

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  added: number;
  removed: number;
}

/** Mirrors the engine's saved result (see src/engine.ts in the ladder CLI). */
export interface SavedResult {
  runId: string;
  project: string;
  projectPath: string;
  task: string;
  model: string;
  costUsd: number;
  seconds: number;
  at: string;
  files: FileChange[];
  alteredTests: string[];
  alteredCheckConfig: string[];
  patchPath: string;
  afterDir: string;
  applied: boolean;
  /** Set once the result has been sent as a pull request. */
  prUrl?: string;
}

export type RunEvent =
  | { type: "note"; text: string }
  | { type: "baseline"; commit: string }
  | { type: "skip"; model: string; reason: string }
  | { type: "plan"; budgetUsd: number; candidates: { model: string; tier: string; free: boolean; estCostUsd: number }[] }
  | { type: "attempt_start"; index: number; model: string }
  | { type: "progress"; index: number; model: string; round: number; phase: "working" | "checking"; requests: number; costUsd: number }
  | { type: "round_failed"; index: number; model: string; round: number; detail: string }
  | { type: "attempt_end"; index: number; model: string; outcome: string; seconds: number; requests: number; costUsd: number; detail: string }
  | { type: "result"; passed: boolean; interrupted: boolean; spentUsd: number; saved: SavedResult | null }
  | { type: "answer"; answered: boolean; interrupted: boolean; text: string; model: string; spentUsd: number }
  | { type: "error"; message: string; baseline?: boolean };

export type RungState = "waiting" | "working" | "checking" | "retrying" | "passed" | "failed" | "error" | "skipped";

export interface Rung {
  model: string;
  label: string;
  tier: string;
  free: boolean;
  estCostUsd: number;
  state: RungState;
  round: number;
  requests: number;
  costUsd: number;
  seconds: number;
  /** One plain sentence on what happened, shown under the rung. */
  detail: string;
}

/** What became of a proposed change after the run. */
export type ResultState = "pending" | "applied" | "discarded" | "superseded";

export type Mode = "ask" | "change" | "plan";

/** One exchange in the conversation: what you wrote, and how Ladder responded. */
export interface RunView {
  id: string;
  /** "ask" answers a question; "plan" proposes how a task would be done; "change" proposes a tested change. */
  mode: Mode;
  task: string;
  status: "starting" | "running" | "passed" | "answered" | "failed" | "stopped" | "error";
  /** True while the untouched project is being checked, before any model runs. */
  checkingBaseline: boolean;
  rungs: Rung[];
  notes: string[];
  spentUsd: number;
  error: string;
  result: SavedResult | null;
  resultState: ResultState;
  /** The written reply, for a question. */
  answer: string;
  answerModel: string;
}

/** One model on the ladder as it stands for this project. Mirrors src/lineup.ts in the engine. */
export interface LineupModel {
  id: string;
  /** A readable name, added by the extension. */
  label?: string;
  free: boolean;
  inputUsdPerM: number | null;
  outputUsdPerM: number | null;
  typicalTaskUsd: number;
  ready: boolean;
  standby: boolean;
  blocker: "none" | "needs_key" | "needs_credit" | "not_allowed" | "quota" | "budget" | "gone" | "other";
  reason: string;
  attempts: number;
  passes: number;
}

export interface Lineup {
  tiers: { name: string; models: LineupModel[] }[];
  ready: number;
  total: number;
  first: string | null;
}

/** The result of running a project's own checks untouched, done once at setup so problems show before a task is sent. */
export type SetupCheck =
  | { state: "running" }
  | { state: "passed"; seconds: number }
  | { state: "failed"; command: string; output: string; timedOut: boolean };

export interface Status {
  project: { name: string; path: string; allowFree: boolean; verify: string[] } | null;
  isGitRepo: boolean;
  keySet: boolean;
  /** Absent when an older engine answers; treated as installed. */
  opencodeInstalled?: boolean;
  sandbox: "on" | "off";
  /** What to do when the sandbox cannot start on this system; null or absent when it can. */
  sandboxProblem?: string | null;
  spentTodayUsd: number;
  dayBudgetUsd: number;
  /** Tier names in order, cheapest first, for the "start at" choice. */
  tiers: string[];
  freeQuota: { used: number; limit: number } | null;
  pending: SavedResult[];
  /** The three below are absent when an older engine answers. */
  perTaskUsd?: number;
  /** OpenRouter balance; null when not connected or unreadable. */
  creditUsd?: number | null;
  lineup?: Lineup;
}

export type Phase = "loading" | "no-folder" | "no-cli" | "no-sandbox" | "no-opencode" | "not-git" | "unregistered" | "ready";

/** Something being done with a proposed change, while it is under way. */
export type ResultAction = "apply" | "undo" | "pr" | "discard" | "restore";

export interface ViewState {
  phase: Phase;
  folderName: string;
  status: Status | null;
  /** The conversation, oldest first. The last turn may still be running. */
  turns: RunView[];
  /** A problem outside any run (e.g. the status check failed). */
  problem: string;
  /** Proposed changes being acted on right now, by run id, so their buttons can say so. */
  busy: Record<string, ResultAction>;
  /** What went wrong the last time a proposed change was acted on, by run id, shown beside its buttons. */
  actionErrors: Record<string, string>;
  /** Set while, and after, the project's checks are tried at setup. */
  setupCheck: SetupCheck | null;
}

export const initialState: ViewState = { phase: "loading", folderName: "", status: null, turns: [], problem: "", busy: {}, actionErrors: {}, setupCheck: null };

/** A copy of a record without one key. */
export function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

/**
 * "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" → "Nemotron 3 Ultra".
 * Model ids are written for machines; the panel should read like a list of names.
 */
export function modelLabel(id: string): string {
  const last = id.split("/").pop() ?? id;
  const words = last
    .replace(/:free$|-free$/, "")
    .replace(/-\d{4}$/, "") // dated checkpoints such as -1017
    .split("-")
    .filter((w) => !/^\d+b$/i.test(w) && !/^a\d+b$/i.test(w)); // parameter counts such as 550b, a55b
  const fix = (w: string): string => {
    if (/^v?\d/.test(w)) return w.toUpperCase().replace(/^V/, "V");
    const known: Record<string, string> = { deepseek: "DeepSeek", minimax: "MiniMax", qwen: "Qwen", glm: "GLM", gpt: "GPT", vl: "VL" };
    return known[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1);
  };
  return words.map(fix).join(" ").replace(/^(Qwen)(\d)/, "$1 $2");
}

const OUTCOME_TEXT: Record<string, string> = {
  failed: "Its changes did not pass the checks.",
  error: "The provider returned an error.",
  timeout: "It ran out of time.",
  over_budget: "Stopped at the task budget.",
  no_changes: "It made no changes.",
  quota: "The free daily allowance ran out.",
  interrupted: "Stopped.",
};

export function startRun(task: string, mode: Mode = "change", id = ""): RunView {
  return { id, mode, task, status: "starting", checkingBaseline: false, rungs: [], notes: [], spentUsd: 0, error: "", result: null, resultState: "pending", answer: "", answerModel: "" };
}

export const isActive = (run: RunView): boolean => run.status === "starting" || run.status === "running";

/**
 * Brings each turn's proposal in line with what is actually waiting on disk.
 * A follow-up folds the earlier waiting change into its own, so the earlier
 * turn must stop offering buttons for a result that no longer exists.
 */
export function reconcile(turns: RunView[], pendingIds: string[], knownWhenAsked?: ReadonlySet<string>): RunView[] {
  return turns.map((t) => {
    if (!t.result) return t;
    // The list can be older than the conversation: a result that arrived after it was asked for is not in it yet.
    if (knownWhenAsked && !knownWhenAsked.has(t.result.runId)) return t;
    // A result written off by mistake, or brought back somewhere else, is waiting again.
    if ((t.resultState === "discarded" || t.resultState === "superseded") && pendingIds.includes(t.result.runId)) return { ...t, resultState: "pending" };
    if (t.resultState !== "pending" || pendingIds.includes(t.result.runId)) return t;
    const laterPassed = turns.slice(turns.indexOf(t) + 1).some((later) => later.result !== null);
    return { ...t, resultState: laterPassed ? "superseded" : "discarded" };
  });
}

/** Results waiting for review that the conversation on screen does not already show. */
export function orphanResults(turns: RunView[], pending: SavedResult[]): SavedResult[] {
  const shown = new Set(turns.map((t) => t.result?.runId));
  return pending.filter((r) => !shown.has(r.runId));
}

function patchRung(run: RunView, index: number, change: Partial<Rung>): RunView {
  return { ...run, rungs: run.rungs.map((r, i) => (i === index ? { ...r, ...change } : r)) };
}

/** Applies one event from `ladder run --json` to the run being shown. Pure. */
export function reduce(run: RunView, e: RunEvent): RunView {
  switch (e.type) {
    case "note":
      return { ...run, notes: [...run.notes, e.text.replace(/^note:\s*/i, "")] };
    case "plan":
      return {
        ...run,
        status: "running",
        rungs: e.candidates.map((c) => ({
          model: c.model, label: modelLabel(c.model), tier: c.tier, free: c.free, estCostUsd: c.estCostUsd,
          state: "waiting", round: 0, requests: 0, costUsd: 0, seconds: 0, detail: "",
        })),
      };
    case "skip": {
      // Models skipped after the plan (budget or quota ran out mid-run) are rungs; earlier skips are not shown.
      const index = run.rungs.findIndex((r) => r.model === e.model && r.state === "waiting");
      return index === -1 ? run : patchRung(run, index, { state: "skipped", detail: `Skipped: ${e.reason}.` });
    }
    case "attempt_start":
      return patchRung({ ...run, checkingBaseline: false }, e.index, { state: "working", round: 1 });
    case "baseline":
      return { ...run, checkingBaseline: true };
    case "progress":
      return patchRung({ ...run, checkingBaseline: false }, e.index, { state: e.phase === "checking" ? "checking" : e.round > 1 ? "retrying" : "working", round: e.round, requests: e.requests, costUsd: e.costUsd });
    case "round_failed":
      return patchRung(run, e.index, { state: "retrying", detail: "First try failed the checks. Showing it the failure and trying again." });
    case "attempt_end": {
      const state: RungState = e.outcome === "passed" || e.outcome === "answered" ? "passed" : e.outcome === "error" || e.outcome === "quota" ? "error" : "failed";
      const detail = e.outcome === "passed" || e.outcome === "answered" ? "" : OUTCOME_TEXT[e.outcome] ?? e.outcome;
      const spentUsd = run.rungs.reduce((sum, r, i) => sum + (i === e.index ? e.costUsd : r.costUsd), 0);
      return patchRung({ ...run, spentUsd }, e.index, { state, seconds: e.seconds, requests: e.requests, costUsd: e.costUsd, detail });
    }
    case "result":
      return {
        ...run,
        checkingBaseline: false,
        spentUsd: e.spentUsd,
        result: e.saved,
        // A project ladder looks after keeps a working change at once; its card must not offer to apply it again.
        resultState: e.saved?.applied === true ? "applied" : run.resultState,
        status: e.interrupted ? "stopped" : e.passed ? "passed" : "failed",
        // A model still marked as working when the run ends was cut off.
        rungs: run.rungs.map((r) => (r.state === "working" || r.state === "checking" || r.state === "retrying" ? { ...r, state: "failed", detail: OUTCOME_TEXT.interrupted ?? "" } : r)),
      };
    case "answer":
      return {
        ...run,
        spentUsd: e.spentUsd,
        answer: e.text,
        answerModel: e.model,
        status: e.interrupted ? "stopped" : e.answered ? "answered" : "failed",
        rungs: run.rungs.map((r) => (r.state === "working" ? { ...r, state: "failed", detail: OUTCOME_TEXT.interrupted ?? "" } : r)),
      };
    case "error":
      return {
        ...run,
        checkingBaseline: false,
        status: "error",
        // The engine's wording names a command-line option; the panel has a tick box for the same thing.
        error: e.baseline === true
          ? "Your project fails its own checks before any change, so nothing was started and nothing was spent. If fixing those checks is the task, tick \"Checks already failing\" and send it again."
          : e.message,
      };
  }
}

/**
 * Settles a turn once its process has gone. The process normally says how it
 * ended; if it was stopped before it could, or died, this says it instead,
 * so a turn can never be left spinning with the composer locked behind it.
 */
export function settleRun(run: RunView, stopped: boolean): RunView {
  if (stopped && (isActive(run) || run.status === "error")) {
    return reduce({ ...run, error: "" }, { type: "result", passed: false, interrupted: true, spentUsd: run.spentUsd, saved: null });
  }
  return isActive(run) ? reduce(run, { type: "error", message: "The run ended unexpectedly." }) : run;
}

/** True for the event that ends a run normally. Without one, the process died and the panel must say so. */
export function isFinal(e: RunEvent): boolean {
  return e.type === "result" || e.type === "answer" || e.type === "error";
}

/** Decides which screen the panel shows from what is known about the folder. */
export function phaseFor(hasFolder: boolean, cliFound: boolean, status: Status | null): Phase {
  if (!hasFolder) return "no-folder";
  if (!cliFound) return "no-cli";
  if (!status) return "loading";
  // Nothing can run without the agent, so this comes before anything about the folder.
  // First, because on a system with no sandbox (Windows outside WSL) nothing else on the list can help.
  if (typeof status.sandboxProblem === "string") return "no-sandbox";
  if (status.opencodeInstalled === false) return "no-opencode";
  if (!status.isGitRepo) return "not-git";
  return status.project ? "ready" : "unregistered";
}

/** Splits a stream of text into complete lines, keeping any unfinished tail for the next chunk. */
export function splitLines(buffer: string, chunk: string): { lines: string[]; rest: string } {
  const parts = (buffer + chunk).split("\n");
  const rest = parts.pop() ?? "";
  return { lines: parts.filter((l) => l.trim().length > 0), rest };
}

/** Reads one line of CLI output as an event; anything that is not one is ignored. */
export function parseEvent(line: string): RunEvent | null {
  try {
    const v = JSON.parse(line) as { type?: unknown };
    return typeof v === "object" && v !== null && typeof v.type === "string" ? (v as RunEvent) : null;
  } catch {
    return null; // A stray non-JSON line (e.g. a warning from a tool) must not break the panel.
  }
}

export function usd(v: number): string {
  return v === 0 ? "free" : `$${v.toFixed(v < 0.1 ? 3 : 2)}`;
}
