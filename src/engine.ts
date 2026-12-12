import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runAgent } from "./agent.js";
import type { FreeQuota } from "./catalog.js";
import { appendAttempt, freeOpenRouterRequestsToday, readLedger, spentToday, statsFor } from "./ledger.js";
import { jobLimits } from "./config.js";
import { limitsUnavailable, type JobLimits } from "./limits.js";
import { PROGRAMS, type ProgramKind } from "./kinds.js";
import { reserve, reservedByOthers } from "./reserve.js";
import { freeQuotaHeadroom, plan, STANDBY, type Skipped } from "./router.js";
import { sandboxAvailable, sandboxHelp, writeSandbox } from "./sandbox.js";
import type { AttemptRecord, Config, ModelInfo, Outcome, ProjectConfig } from "./types.js";
import { historyText, loadThread, saveThread, type Thread } from "./thread.js";
import { commandsIn, findBlanks, knownProblems, OPENS_CHECK, PAGE_RULES } from "./pagecheck.js";
import { verify, type VerifyResult } from "./verify.js";
import { applyInWorkspace, collectChanges, createWorkspace, removeWorkspace, uncommittedCount, type Changes, type FileChange, type Workspace, findNodeModules, enclosingRepo, outsideLinks } from "./workspace.js";

/** Where everything per-user lives. One root so tests can redirect all of it. */
export interface Paths {
  home: string;
  ledger: string;
  catalog: string;
  projects: string;
  patches: string;
  workspaces: string;
  /** Per-run scratch files: agent configs and sandbox profiles. */
  run: string;
  /** Which commits have already been shown to pass their checks untouched. */
  baselines: string;
  /** Conversations: what was asked and proposed, so follow-ups have context. */
  threads: string;
}

export function pathsUnder(home: string): Paths {
  return {
    home,
    ledger: join(home, "ledger.jsonl"),
    catalog: join(home, "catalog.json"),
    projects: join(home, "projects.json"),
    patches: join(home, "patches"),
    workspaces: join(home, "workspaces"),
    run: join(home, "run"),
    baselines: join(home, "baselines.json"),
    threads: join(home, "threads"),
  };
}

/**
 * What happens during a run, as data. The terminal output and the editor
 * panel are both drawn from these, so they cannot drift apart.
 */
export type RunEvent =
  | { type: "note"; text: string }
  | { type: "baseline"; commit: string }
  | { type: "skip"; model: string; reason: string }
  | { type: "plan"; budgetUsd: number; candidates: { model: string; tier: string; free: boolean; estCostUsd: number }[] }
  | { type: "attempt_start"; index: number; model: string }
  | { type: "progress"; index: number; model: string; round: number; phase: "working" | "checking"; requests: number; costUsd: number }
  | { type: "round_failed"; index: number; model: string; round: number; detail: string }
  | { type: "attempt_end"; index: number; model: string; outcome: Outcome; seconds: number; requests: number; costUsd: number; detail: string };

/** A passing result kept on disk until it is applied or discarded. */
export interface SavedResult {
  runId: string;
  project: string;
  projectPath: string;
  task: string;
  model: string;
  costUsd: number;
  seconds: number;
  at: string;
  sourceCommit: string;
  files: FileChange[];
  alteredTests: string[];
  alteredCheckConfig: string[];
  patchPath: string;
  /** Folder holding the changed files as they are after the patch, for side-by-side review. */
  afterDir: string;
  applied: boolean;
  /** Set once the result has been sent to the remote as a pull request. */
  prUrl?: string;
  /** Set when the user discarded it. It can be brought back for a while, then it is deleted. */
  discardedAt?: string;
  /** How it was shown to work: the project's own tests, or its pages opened in a browser, or (with no browser) its files read. */
  checkedBy?: "tests" | "browser" | "files";
  /** A picture of the front page with this change, when one could be taken. */
  picturePath?: string;
  /** What the model said it did, in its own words. */
  summary?: string;
  /** Details the pages still wait for, which only the person knows ("phone number"). */
  blanks?: string[];
}

const resultMetaPath = (paths: Paths, project: string, runId: string): string => join(paths.patches, `${project}-${runId}.json`);

/** Saves the patch, a copy of each changed file as it now is, and a description of the run. */
function saveResult(paths: Paths, ws: Workspace, changes: Changes, v: VerifyResult, meta: Omit<SavedResult, "patchPath" | "afterDir" | "files" | "alteredTests" | "alteredCheckConfig" | "applied" | "checkedBy" | "picturePath" | "blanks">): SavedResult {
  const base = join(paths.patches, `${meta.project}-${meta.runId}`);
  const afterDir = join(base, "after");
  writeFileSync(`${base}.patch`, changes.patch);
  for (const f of changes.details) {
    if (f.status === "deleted") continue;
    mkdirSync(dirname(join(afterDir, f.path)), { recursive: true });
    cpSync(join(ws.dir, f.path), join(afterDir, f.path));
  }
  const picturePath = join(base, "preview.webp");
  if (v.picture) { mkdirSync(base, { recursive: true }); writeFileSync(picturePath, v.picture); }
  const blanks = v.opened !== undefined ? findBlanks(ws.dir, changes.files) : [];
  const saved: SavedResult = { ...meta, ...(blanks.length > 0 ? { blanks } : {}), checkedBy: v.opened ?? "tests", ...(v.picture ? { picturePath } : {}), files: changes.details, alteredTests: changes.alteredTests, alteredCheckConfig: changes.alteredCheckConfig, patchPath: `${base}.patch`, afterDir, applied: false };
  writeFileSync(`${base}.json`, JSON.stringify(saved, null, 2));
  return saved;
}

/** Every saved result on disk for a project, including discarded ones, newest first. Unreadable entries are skipped. */
function readResults(paths: Paths, project: string): SavedResult[] {
  if (!existsSync(paths.patches)) return [];
  const found: SavedResult[] = [];
  for (const f of readdirSync(paths.patches)) {
    if (!f.startsWith(`${project}-`) || !f.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(paths.patches, f), "utf8")) as SavedResult;
      if (r.project === project && existsSync(r.patchPath)) found.push(r);
    } catch {
      // A half-written description is ignored; its patch file is still on disk.
    }
  }
  return found.sort((a, b) => b.at.localeCompare(a.at));
}

/** Saved results for a project, newest first. Discarded ones are left out, so nothing can build on them. */
export function listResults(paths: Paths, project: string): SavedResult[] {
  return readResults(paths, project).filter((r) => r.discardedAt === undefined);
}

export function updateResult(paths: Paths, result: SavedResult, change: Partial<Pick<SavedResult, "applied" | "prUrl" | "discardedAt">>): void {
  writeFileSync(resultMetaPath(paths, result.project, result.runId), JSON.stringify({ ...result, ...change }, null, 2));
}

export function markApplied(paths: Paths, result: SavedResult): void {
  updateResult(paths, result, { applied: true });
}

/** How long a discarded result can still be brought back. */
const DISCARD_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Discards a result at the user's request. The files stay for a week: a stray click must not cost a paid run. */
export function setAsideResult(paths: Paths, result: SavedResult, now: Date): void {
  updateResult(paths, result, { discardedAt: now.toISOString() });
}

/** Brings a discarded result back: the one named, or the most recently discarded. Undefined if there is none. */
export function restoreResult(paths: Paths, project: string, runId?: string): SavedResult | undefined {
  const discarded = readResults(paths, project).filter((r) => r.discardedAt !== undefined);
  const found = runId !== undefined
    ? discarded.find((r) => r.runId === runId)
    : discarded.sort((a, b) => (b.discardedAt ?? "").localeCompare(a.discardedAt ?? ""))[0];
  if (!found) return undefined;
  const { discardedAt: _gone, ...restored } = found;
  writeFileSync(resultMetaPath(paths, project, restored.runId), JSON.stringify(restored, null, 2));
  return restored;
}

/** Deletes a project's discarded results once they are too old to bring back. Returns how many. */
export function purgeDiscarded(paths: Paths, project: string, now: Date): number {
  const old = readResults(paths, project).filter((r) => r.discardedAt !== undefined && now.getTime() - Date.parse(r.discardedAt) > DISCARD_KEEP_MS);
  for (const r of old) deleteResult(paths, r);
  return old.length;
}

/**
 * Removes everything ladder kept about a project: its results (kept, waiting and discarded), its conversations
 * and its baseline. Without this a later project given the same name would inherit the old one's history.
 * The project's own folder is not this function's business.
 */
export function forgetProject(paths: Paths, project: string): void {
  for (const r of readResults(paths, project)) deleteResult(paths, r);
  if (existsSync(paths.threads)) {
    for (const f of readdirSync(paths.threads)) {
      if (!f.endsWith(".json")) continue;
      try {
        if ((JSON.parse(readFileSync(join(paths.threads, f), "utf8")) as { project?: unknown }).project === project) rmSync(join(paths.threads, f), { force: true });
      } catch {
        // Not a conversation this code can read, so not one it should delete.
      }
    }
  }
  const baselines = readBaselines(paths.baselines);
  if (baselines[project] !== undefined) {
    delete baselines[project];
    writeFileSync(paths.baselines, JSON.stringify(baselines, null, 2));
  }
}

/** Deletes a result for good. For a result whose content lives on in a newer one, or that has expired. */
export function deleteResult(paths: Paths, result: SavedResult): void {
  rmSync(result.patchPath, { force: true });
  rmSync(dirname(result.afterDir), { recursive: true, force: true });
  rmSync(resultMetaPath(paths, result.project, result.runId), { force: true });
}

/**
 * Holds this run's share of today's budget while it works. Two runs started
 * together (two editor windows, or the panel and a terminal) would otherwise
 * each see the whole day's allowance and could spend it twice.
 */
async function withReservation<T>(input: TaskInput, run: (input: TaskInput) => Promise<T>): Promise<T> {
  const now = input.now ?? ((): Date => new Date());
  const others = reservedByOthers(input.paths.run);
  const mine = Math.max(0, Math.min(input.config.budget.perTaskUsd, input.config.budget.perDayUsd - spentToday(readLedger(input.paths.ledger), now()) - others));
  const release = reserve(input.paths.run, mine);
  try {
    return await run({ ...input, reservedByOthersUsd: others });
  } finally {
    release();
  }
}

export interface TaskInput {
  /** Budget other runs in progress have set aside; filled in by the engine. */
  reservedByOthersUsd?: number;
  config: Config;
  projectName: string;
  project: ProjectConfig;
  task: string;
  startTier?: string;
  /** Continue this conversation: earlier messages are shown to the model and earlier results are built on. */
  threadId?: string;
  /** Set when the task is to repair checks that already fail, so the baseline is not required to pass. */
  failingBaselineOk?: boolean;
  /** For a read-only run: "plan" asks for a plan of the task instead of an answer to a question. */
  readOnlyMode?: "ask" | "plan" | "chat";
  /** For a read-only run: exactly what to send the model, instead of the usual instructions for a question. */
  prompt?: string;
  /** For a read-only run: why a reply will not do, or undefined if it will. One that will not do moves on to the next model. */
  refuse?: (reply: string) => string | undefined;
  catalog: ModelInfo[];
  /** The provider's own count of free requests used today, when it could be read. */
  quota?: FreeQuota;
  paths: Paths;
  opencodeBin: string;
  /** Receives each line of the human-readable account of the run. */
  log: (line: string) => void;
  /** Receives the same account as structured events. */
  onEvent?: (event: RunEvent) => void;
  /** Aborted when the user interrupts. The engine stops, records what was spent and cleans up. */
  signal?: AbortSignal;
  now?: () => Date;
}

export interface TaskResult {
  passed: boolean;
  interrupted: boolean;
  attempts: AttemptRecord[];
  skipped: Skipped[];
  spentUsd: number;
  patchPath?: string;
  /** Set on a pass: the saved, reviewable result. */
  saved?: SavedResult;
  files: string[];
  alteredTests: string[];
  alteredCheckConfig: string[];
}

const usd = (v: number): string => (v === 0 ? "free" : `$${v.toFixed(v < 0.1 ? 3 : 2)}`);
const STALE_WORKSPACE_MS = 24 * 60 * 60 * 1000;

/** Removes copies left behind by a crash or power loss; a normal run cleans up after itself. */
export function pruneWorkspaces(root: string, now: Date, maxAgeMs = STALE_WORKSPACE_MS): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  for (const name of entries) {
    const dir = join(root, name);
    let age: number;
    try {
      age = now.getTime() - statSync(dir).mtimeMs;
    } catch {
      continue; // Another run removed its own copy between the listing and this look.
    }
    if (age > maxAgeMs) {
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/** Earlier results from the same conversation that a follow-up should start from. */
interface Priors {
  thread: Thread | undefined;
  history: string;
  /** Results the user already applied to the real project (in order). */
  applied: SavedResult[];
  /** The newest result still waiting for review; a follow-up extends it. */
  pending: SavedResult | undefined;
}

function loadPriors(paths: Paths, project: string, threadId: string | undefined, managed = false): Priors {
  if (threadId === undefined) return { thread: undefined, history: "", applied: [], pending: undefined };
  const thread = loadThread(paths.threads, threadId, project);
  // Where ladder keeps the history, each kept change is already in the last save point, and one that was
  // undone must stay undone: only the words of the conversation carry over.
  if (managed) return { thread, history: historyText(thread), applied: [], pending: undefined };
  const ids = thread.turns.map((t) => t.runId).filter((id): id is string => id !== undefined);
  const results = listResults(paths, project);
  const mine = ids.map((id) => results.find((r) => r.runId === id)).filter((r): r is SavedResult => r !== undefined);
  const waiting = mine.filter((r) => !r.applied);
  return { thread, history: historyText(thread), applied: mine.filter((r) => r.applied), pending: waiting[waiting.length - 1] };
}

/**
 * Puts earlier results into a fresh copy. Applied ones become part of the
 * starting point, so the next patch is only the new work and fits on top of
 * what the user already has. The pending one is left as an open change, so
 * the next patch replaces it with the two combined. Returns the patch text of
 * that open change (empty if none), used to tell whether the model added anything.
 */
async function applyPriors(ws: Workspace, priors: Priors, note: (text: string) => void): Promise<{ priorPatch: string; pendingIncluded: boolean }> {
  for (const r of priors.applied) await applyInWorkspace(ws, r.patchPath, true);
  if (!priors.pending) return { priorPatch: "", pendingIncluded: false };
  if (!(await applyInWorkspace(ws, priors.pending.patchPath, false))) {
    note("note: the earlier proposed change no longer fits the project, so this starts from the last commit.");
    return { priorPatch: "", pendingIncluded: false };
  }
  return { priorPatch: (await collectChanges(ws)).patch, pendingIncluded: true };
}

function recordTurns(paths: Paths, priors: Priors, kind: "ask" | "change", userText: string, reply: string, at: string, runId?: string): void {
  if (!priors.thread) return;
  priors.thread.turns.push({ at, role: "user", kind, text: userText }, { at, role: "assistant", kind, text: reply, ...(runId !== undefined ? { runId } : {}) });
  saveThread(paths.threads, priors.thread);
}

const withHistory = (history: string, body: string): string => (history.length === 0 ? body : `Conversation so far, for context:\n\n${history}\n\n---\n\nThe new message:\n\n${body}`);

export function buildAskPrompt(question: string, history: string): string {
  return withHistory(history, [
    question,
    "",
    "Answer the question by reading the code in this folder. Do not change any files and do not run commands; you are not able to.",
    "Be concrete: name the files and functions you are describing. If you are unsure, say what you could not confirm.",
  ].join("\n"));
}

/** The general conversation: no project is being worked on, so nothing in the folder matters and nothing should be looked for. */
export function buildChatPrompt(message: string, history: string): string {
  return withHistory(history, [
    message,
    "",
    "You are Ladder AI, a helpful general assistant. This is a conversation, not work on a project: answer the message itself.",
    "There is nothing useful in this folder. Do not read files, change files or run commands; answer from what you know.",
    "Write for the person in front of you: clear and direct, in the language they wrote in, with short examples where they help. Use Markdown for lists, tables and code.",
    "If you are not sure of something, or it may have changed since you were trained, say so plainly. You cannot browse the internet.",
    "If they want a website or a program built, tell them they can start a project for it from the menu.",
  ].join("\n"));
}

/** Plan mode: the model proposes how it would do a task, so the user can correct it before anything is spent on doing it. */
export function buildPlanPrompt(task: string, history: string): string {
  return withHistory(history, [
    `Plan this task, but do not carry it out: ${task}`,
    "",
    "Read the code in this folder first. You cannot change files or run commands.",
    "Reply with a short numbered plan: which files you would change and how, what you would add to the tests, and anything risky or unclear that the person should decide before you start.",
    "Name real files and functions. Do not write the full code.",
  ].join("\n"));
}

export function buildPrompt(task: string, checks: string[], failure?: { command: string; output: string }, history = "", kind?: ProgramKind): string {
  const commands = commandsIn(checks);
  const rules = [
    ...(kind !== undefined ? [PROGRAMS[kind].rules] : []),
    ...(commands.length > 0 ? [`When you are finished these commands must pass: ${commands.map((c) => `\`${c}\``).join(", ")}. Run them to check your work.`, "Do not delete, skip or weaken existing tests to make them pass."] : []),
    ...(checks.includes(OPENS_CHECK) ? [PAGE_RULES] : []),
    "You cannot install packages or use the network. Keep the change focused on the task.",
  ].join("\n");
  if (!failure) return withHistory(history, `${task}\n\n${rules}`);
  return withHistory(history, [
    `Task: ${task}`,
    "",
    "A previous attempt at this task is already applied in this working tree, but it did not pass.",
    failure.command === OPENS_CHECK ? "When its pages were opened in a browser, these problems were found:" : `\`${failure.command}\` failed with:`,
    "",
    failure.output,
    "",
    "Find the cause and fix it.",
    rules,
  ].join("\n"));
}

/** Thrown when the project fails its own checks before any model has touched it. */
export class BaselineError extends Error {}

function baselineKey(ws: Workspace, project: ProjectConfig, sandboxed: boolean): string {
  return JSON.stringify([ws.sourceCommit, project.verify, sandboxed]);
}

function readBaselines(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  } catch {
    return {}; // Only a cache: if unreadable, the baseline is simply checked again.
  }
}

export function recordBaseline(paths: Paths, name: string, ws: Workspace, project: ProjectConfig, sandboxed: boolean): void {
  const all = readBaselines(paths.baselines);
  all[name] = baselineKey(ws, project, sandboxed);
  mkdirSync(paths.home, { recursive: true });
  writeFileSync(paths.baselines, JSON.stringify(all, null, 2));
}

/**
 * Confirms the untouched commit passes its checks, once per commit. Without
 * this a project that is already broken would fail every model in turn,
 * spending the whole ladder's budget and blaming the models for it.
 */
/** Why nothing can run while ladder's own folder sits inside a git repository, or undefined when it does not. */
export function insideRepoProblem(paths: Paths): string | undefined {
  const repo = enclosingRepo(paths.workspaces);
  if (repo === undefined) return undefined;
  return `ladder keeps its working copies in ${paths.workspaces}, which is inside the git repository at ${repo}. The agent treats a whole repository as the project, so it could read and change everything in ${repo}, not just the copy. Point ladder at a folder outside any repository by setting LADDER_HOME (for example: export LADDER_HOME=/Users/Shared/ladder-$USER on macOS, or /var/tmp/ladder-$USER on Linux).`;
}

function refuseInsideRepo(paths: Paths): void {
  const problem = insideRepoProblem(paths);
  if (problem !== undefined) throw new Error(problem);
}

async function ensureBaseline(input: TaskInput, ws: Workspace, sandboxProfile: string | undefined): Promise<void> {
  const { paths, project, projectName: name, config } = input;
  const sandboxed = sandboxProfile !== undefined;
  if (input.failingBaselineOk === true) return;
  // Pages are judged against how they were before (see knownProblems), so they need no passing start.
  const commands = commandsIn(project.verify);
  if (commands.length === 0) return;
  if (readBaselines(paths.baselines)[name] === baselineKey(ws, project, sandboxed)) return;
  input.log(`Checking that commit ${ws.sourceCommit.slice(0, 8)} passes its checks before any model runs (once per commit)…`);
  input.onEvent?.({ type: "baseline", commit: ws.sourceCommit });
  const v = await verify(ws.dir, commands, config.verifyTimeoutMinutes * 60_000, sandboxProfile, undefined, jobLimits(config));
  if (!v.passed) {
    throw new BaselineError(`the project fails its own checks before any change: \`${v.failedCommand ?? "?"}\`${v.timedOut ? " timed out" : " failed"}. Nothing was spent. If fixing that is the task, add --failing-ok. Otherwise fix it first; "ladder doctor ${name}" shows the output.`);
  }
  recordBaseline(paths, name, ws, project, sandboxed);
}

/**
 * Runs one task up the ladder: for each planned model, make a clean copy, let
 * the agent work, run the checks, and stop at the first pass.
 *
 * Every attempt is written to the ledger in a `finally`, including ones that
 * crash or are interrupted: money already spent must always count against
 * the budget.
 */
export function runTask(input: TaskInput): Promise<TaskResult> {
  return withReservation(input, runTaskReserved);
}

/** The limits this config asks for. Refuses to go on where they were asked for and cannot be enforced. */
function requireLimits(config: Config): JobLimits | undefined {
  const limits = jobLimits(config);
  const why = limits !== undefined ? limitsUnavailable() : undefined;
  if (why !== undefined) throw new Error(`${why}. (Setting "limits": "off" in the config removes the protection: one job could then take all of this machine's memory or disk.)`);
  return limits;
}

async function runTaskReserved(input: TaskInput): Promise<TaskResult> {
  const { config, project, projectName: name, task, paths, log } = input;
  const now = input.now ?? ((): Date => new Date());
  const aborted = (): boolean => input.signal?.aborted === true;
  const short = (id: string): string => id.split("/").pop() ?? id;
  const emit = (event: RunEvent): void => input.onEvent?.(event);
  const note = (text: string): void => { log(text); emit({ type: "note", text }); };

  refuseInsideRepo(paths);
  const limits = requireLimits(config);
  if (config.sandbox !== "off" && !sandboxAvailable()) {
    throw new Error(`the sandbox that confines model-written code cannot be started here. ${sandboxHelp()} (Setting "sandbox": "off" in the config removes the protection: model-written code would run with your full permissions.)`);
  }
  if (config.sandbox === "off") note("WARNING: sandbox is off. Model-written code will run with your full user permissions, and can read this project's real .env through its dependencies.");

  pruneWorkspaces(paths.workspaces, now());
  const dirty = await uncommittedCount(project.path);
  if (dirty > 0) note(`note: ${dirty} uncommitted change(s) in ${project.path} are NOT included; attempts start from the last commit.`);

  const priors = loadPriors(paths, name, input.threadId, project.managed === true);
  const history = readLedger(paths.ledger);
  const budget = Math.max(0, Math.min(config.budget.perTaskUsd, config.budget.perDayUsd - spentToday(history, now()) - (input.reservedByOthersUsd ?? 0)));
  const freeCap = input.quota?.limit ?? config.openRouterFreeDailyRequests;
  let freeUsed = input.quota?.used ?? freeOpenRouterRequestsToday(history, now());
  const { candidates, skipped } = plan({
    ladder: config.ladder,
    catalog: input.catalog,
    allowFree: project.allowFree,
    stats: (model) => statsFor(history, name, model),
    freeRequestsToday: freeUsed,
    freeDailyCap: freeCap,
    budgetUsd: budget, perTier: config.modelsPerTier,
    ...(input.startTier !== undefined ? { startTier: input.startTier } : {}),
  });
  for (const s of skipped) { if (s.reason.startsWith(STANDBY)) continue; log(`skip ${s.model}: ${s.reason}`); emit({ type: "skip", model: s.model, reason: s.reason }); }

  const result: TaskResult = { passed: false, interrupted: false, attempts: [], skipped, spentUsd: 0, files: [], alteredTests: [], alteredCheckConfig: [] };
  if (candidates.length === 0) throw new Error("no usable model for this task (see skips above)");
  log(`Plan: ${candidates.map((c) => short(c.model.id)).join(" → ")}  (task budget ${usd(budget)})\n`);
  emit({ type: "plan", budgetUsd: budget, candidates: candidates.map((c) => ({ model: c.model.id, tier: c.tier, free: c.model.free, estCostUsd: c.estCostUsd })) });

  // Random suffix: two runs started in the same instant must not share a working copy.
  const runId = `${now().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
  const emptyConfigHome = join(paths.run, "empty-config-home");
  mkdirSync(paths.patches, { recursive: true });
  mkdirSync(emptyConfigHome, { recursive: true });

  for (const [i, cand] of candidates.entries()) {
    if (aborted()) break;
    const remaining = budget - result.spentUsd;
    if (!cand.model.free && cand.estCostUsd > remaining) {
      log(`skip ${cand.model.id}: not enough budget left (${usd(Math.max(0, remaining))})`);
      emit({ type: "skip", model: cand.model.id, reason: "not enough budget left" });
      continue;
    }
    // The free allowance is shared by every model in this run, so it is checked again here.
    const metered = cand.model.free && cand.model.provider === "openrouter";
    if (metered && freeUsed + freeQuotaHeadroom(freeCap) > freeCap) {
      log(`skip ${cand.model.id}: free daily quota nearly used (${freeUsed}/${freeCap})`);
      emit({ type: "skip", model: cand.model.id, reason: `free daily quota nearly used (${freeUsed}/${freeCap})` });
      continue;
    }
    log(`[${i + 1}/${candidates.length}] ${cand.model.id} (${cand.tier})`);
    emit({ type: "attempt_start", index: i, model: cand.model.id });

    const started = Date.now();
    const rec: AttemptRecord = {
      ts: now().toISOString(), runId, project: name, task, model: cand.model.id, tier: cand.tier, free: cand.model.free,
      // Assume the worst until proven otherwise, so a crash is never recorded as a model failure.
      outcome: "error", costUsd: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, requests: 0, seconds: 0, rounds: 0,
    };
    let detail = "";
    let failedChecks = false;
    let ws: Workspace | undefined;
    const scratch: string[] = [];
    try {
      ws = await createWorkspace(project.path, paths.workspaces, `${name}-${runId}-${i}`, project.linkNodeModules === true);
      if (ws.removedLinks.length > 0) note(`note: links that point outside the project were left out of the copy: ${ws.removedLinks.join(", ")}`);
      const configPath = join(paths.run, `${runId}-${i}.json`);
      scratch.push(configPath);
      let sandbox: { profilePath: string; shellPath: string } | undefined;
      if (config.sandbox !== "off") {
        const stripEnv = config.endpoints.flatMap((e) => (e.apiKeyEnv !== undefined ? [e.apiKeyEnv] : []));
        sandbox = writeSandbox(paths.run, `${runId}-${i}`, { workspace: ws.dir, projectPath: project.path, extraRead: config.sandboxAllowRead, stripEnv, relaxed: config.sandbox === "relaxed" }, findNodeModules(project.path).map((p) => join(project.path, p)));
        scratch.push(sandbox.profilePath, sandbox.shellPath);
      }
      await ensureBaseline(input, ws, sandbox?.profilePath);
      const { priorPatch, pendingIncluded } = await applyPriors(ws, priors, note);
      const known = project.verify.includes(OPENS_CHECK) ? await knownProblems(ws.dir, limits) : undefined;

      let failure: { command: string; output: string } | undefined;
      for (let round = 1; round <= config.roundsPerModel; round++) {
        if (aborted()) { rec.outcome = "interrupted"; break; }
        rec.rounds = round;
        const res = await runAgent({
          model: cand.model,
          dir: ws.dir,
          prompt: buildPrompt(task, project.verify, failure, priors.history, project.kind),
          configPath,
          verifyCommands: commandsIn(project.verify),
          timeoutMs: config.attemptTimeoutMinutes * 60_000,
          costCeilingUsd: Math.max(0, remaining - rec.costUsd),
          bin: input.opencodeBin,
          isolatedConfigHome: emptyConfigHome, ...(config.sealAgent === true ? { seal: true, hide: [paths.home] } : {}), ...(limits !== undefined ? { limits } : {}),
          ...(metered ? { requestCeiling: Math.max(1, freeCap - freeUsed) } : {}),
          ...(sandbox ? { sandboxShell: sandbox.shellPath } : {}),
          onProgress: (requests: number, cost: number) => emit({ type: "progress", index: i, model: cand.model.id, round, phase: "working", requests: rec.requests + requests, costUsd: rec.costUsd + cost }),
        });
        rec.costUsd += res.costUsd;
        rec.requests += res.requests;
        if (metered) freeUsed += res.requests;
        for (const k of ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const) rec.tokens[k] += res.tokens[k];
        if (aborted()) { rec.outcome = "interrupted"; break; }
        if (res.status !== "ok") {
          // A model that already failed its checks keeps that verdict even if the retry then broke.
          rec.outcome = failedChecks ? "failed" : res.status;
          detail = res.status === "quota" ? "free daily quota reached" : res.errorText;
          break;
        }

        // Made by the model's code during its checks; the agent's file tools would have followed it out of the copy.
        const links = outsideLinks(ws.dir);
        if (links.length > 0) { rec.outcome = "error"; detail = `the attempt created links pointing outside the working copy (${links.slice(0, 3).join(", ")}); it was thrown away`; break; }

        const changes = await collectChanges(ws);
        // With an earlier change already in the copy, "nothing new" means the patch is unchanged.
        if (changes.files.length === 0 || changes.patch === priorPatch) { rec.outcome = "no_changes"; detail = res.lastText.slice(0, 300); break; }

        emit({ type: "progress", index: i, model: cand.model.id, round, phase: "checking", requests: rec.requests, costUsd: rec.costUsd });
        const v = await verify(ws.dir, project.verify, config.verifyTimeoutMinutes * 60_000, sandbox?.profilePath, known, limits);
        if (aborted()) { rec.outcome = "interrupted"; break; }
        if (v.passed) {
          // Collected again: the checks themselves may have rewritten files (snapshots, formatters).
          const final = await collectChanges(ws);
          const saved = saveResult(paths, ws, final, v, {
            runId, project: name, projectPath: project.path, task, model: cand.model.id, costUsd: result.spentUsd + rec.costUsd,
            seconds: Math.round((Date.now() - started) / 1000), at: now().toISOString(), sourceCommit: ws.sourceCommit,
            ...(res.lastText.trim().length > 0 ? { summary: res.lastText.trim().slice(0, 3000) } : {}),
          });
          rec.outcome = "passed";
          rec.suspect = final.alteredTests.length > 0 || final.alteredCheckConfig.length > 0;
          // The new result contains the earlier pending one, which would now only confuse a reviewer.
          // Looked up afresh: if it was applied while this run was working, it is now the only record that lets it be undone.
          if (pendingIncluded && priors.pending) {
            const earlier = priors.pending;
            const current = listResults(paths, name).find((r) => r.runId === earlier.runId);
            if (current && !current.applied) deleteResult(paths, current);
          }
          result.passed = true;
          result.patchPath = saved.patchPath;
          result.saved = saved;
          result.files = final.files;
          result.alteredTests = final.alteredTests;
          result.alteredCheckConfig = final.alteredCheckConfig;
          break;
        }
        // The baseline passed, so a check that now fails or hangs is the model's doing.
        failedChecks = true;
        rec.outcome = "failed";
        detail = v.failedCommand === OPENS_CHECK ? "its pages do not open properly" : `\`${v.failedCommand ?? "?"}\` ${v.timedOut ? "timed out" : "failed"}`;
        if (v.timedOut) break; // Feeding a timeout back to the model would only double the wait.
        failure = { command: v.failedCommand ?? "", output: v.output };
        if (round < config.roundsPerModel) {
          log(`  round ${round}: ${detail}; giving the model the failure output`);
          emit({ type: "round_failed", index: i, model: cand.model.id, round, detail });
        }
      }
    } catch (err) {
      if (err instanceof BaselineError) {
        if (ws) removeWorkspace(ws);
        for (const f of scratch) rmSync(f, { force: true });
        ws = undefined;
        throw err; // Not an attempt: no model ran, so nothing is recorded.
      }
      detail = err instanceof Error ? err.message : String(err);
      if (aborted()) rec.outcome = "interrupted";
    } finally {
      if (ws) {
        rec.seconds = Math.round((Date.now() - started) / 1000);
        appendAttempt(paths.ledger, rec);
        result.attempts.push(rec);
        result.spentUsd += rec.costUsd;
        try {
          removeWorkspace(ws);
        } catch {
          // Left for the next run's clean-up; a folder that will not delete must not cost the result.
        }
      } else if (rec.outcome === "error" && detail.length > 0) {
        // The copy could not even be made; still on the record so the failure is visible in stats.
        appendAttempt(paths.ledger, rec);
        result.attempts.push(rec);
      }
      for (const f of scratch) rmSync(f, { force: true });
    }

    emit({ type: "attempt_end", index: i, model: cand.model.id, outcome: rec.outcome, seconds: rec.seconds, requests: rec.requests, costUsd: rec.costUsd, detail: detail.slice(0, 600) });
    const head = `${rec.seconds}s, ${rec.requests} requests, ${usd(rec.costUsd)}`;
    if (rec.outcome === "passed") { log(`  PASSED in ${head}`); break; }
    if (rec.outcome === "interrupted") { log(`  interrupted after ${head}`); break; }
    const label = { failed: "FAILED checks", error: "ERRORED", timeout: "TIMED OUT", over_budget: "STOPPED at budget", no_changes: "made NO CHANGES", quota: "STOPPED at free quota", answered: "answered" }[rec.outcome];
    log(`  ${label} after ${head}${detail ? `: ${detail.slice(0, 400)}` : ""}`);
  }
  result.interrupted = aborted();
  const reply = result.saved
    ? `I proposed a change that passes the checks. Files: ${result.saved.files.map((f) => `${f.path} (${f.status})`).join(", ")}.`
    : result.interrupted ? "The run was stopped before a change was produced." : "No change was produced: none of the models passed the checks.";
  recordTurns(paths, priors, "change", task, reply, now().toISOString(), result.saved?.runId);
  return result;
}

export interface AskResult {
  answered: boolean;
  interrupted: boolean;
  text: string;
  model: string;
  spentUsd: number;
  attempts: AttemptRecord[];
}

/**
 * Answers a question about the project without changing it. The agent reads
 * a clean copy with editing and the shell switched off, so there is nothing
 * to verify and no patch. The cheapest usable model answers; the next is
 * tried only if that one errors or says nothing.
 */
export function askQuestion(input: TaskInput): Promise<AskResult> {
  return withReservation(input, askQuestionReserved);
}

async function askQuestionReserved(input: TaskInput): Promise<AskResult> {
  const { config, project, projectName: name, task: question, paths, log } = input;
  const now = input.now ?? ((): Date => new Date());
  const aborted = (): boolean => input.signal?.aborted === true;
  const emit = (event: RunEvent): void => input.onEvent?.(event);

  refuseInsideRepo(paths);
  const limits = requireLimits(config);
  pruneWorkspaces(paths.workspaces, now());
  const priors = loadPriors(paths, name, input.threadId, project.managed === true);
  const ledger = readLedger(paths.ledger);
  const budget = Math.max(0, Math.min(config.budget.perTaskUsd, config.budget.perDayUsd - spentToday(ledger, now()) - (input.reservedByOthersUsd ?? 0)));
  const freeCap = input.quota?.limit ?? config.openRouterFreeDailyRequests;
  let freeUsed = input.quota?.used ?? freeOpenRouterRequestsToday(ledger, now());
  const { candidates, skipped } = plan({
    ladder: config.ladder, catalog: input.catalog, allowFree: project.allowFree, stats: (model) => statsFor(ledger, name, model),
    freeRequestsToday: freeUsed, freeDailyCap: freeCap, budgetUsd: budget, perTier: config.modelsPerTier,
    ...(input.startTier !== undefined ? { startTier: input.startTier } : {}),
  });
  for (const s of skipped) { if (s.reason.startsWith(STANDBY)) continue; log(`skip ${s.model}: ${s.reason}`); emit({ type: "skip", model: s.model, reason: s.reason }); }
  if (candidates.length === 0) throw new Error("no usable model for this question (see skips above)");
  emit({ type: "plan", budgetUsd: budget, candidates: candidates.map((c) => ({ model: c.model.id, tier: c.tier, free: c.model.free, estCostUsd: c.estCostUsd })) });

  const runId = `${now().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
  const emptyConfigHome = join(paths.run, "empty-config-home");
  mkdirSync(emptyConfigHome, { recursive: true });
  const result: AskResult = { answered: false, interrupted: false, text: "", model: "", spentUsd: 0, attempts: [] };

  for (const [i, cand] of candidates.entries()) {
    if (aborted() || result.answered) break;
    const remaining = budget - result.spentUsd;
    const metered = cand.model.free && cand.model.provider === "openrouter";
    if ((!cand.model.free && cand.estCostUsd > remaining) || (metered && freeUsed + freeQuotaHeadroom(freeCap) > freeCap)) continue;
    log(`[${i + 1}/${candidates.length}] ${cand.model.id} (${cand.tier})`);
    emit({ type: "attempt_start", index: i, model: cand.model.id });

    const started = Date.now();
    const rec: AttemptRecord = {
      ts: now().toISOString(), runId, project: name, task: question, model: cand.model.id, tier: cand.tier, free: cand.model.free,
      outcome: "error", costUsd: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, requests: 0, seconds: 0, rounds: 1,
    };
    let detail = "";
    let ws: Workspace | undefined;
    const configPath = join(paths.run, `${runId}-${i}.json`);
    try {
      ws = await createWorkspace(project.path, paths.workspaces, `${name}-${runId}-${i}`, false);
      await applyPriors(ws, priors, (text) => { log(text); emit({ type: "note", text }); });
      const res = await runAgent({
        model: cand.model, dir: ws.dir, prompt: input.prompt !== undefined ? input.prompt : input.readOnlyMode === "plan" ? buildPlanPrompt(question, priors.history) : input.readOnlyMode === "chat" ? buildChatPrompt(question, priors.history) : buildAskPrompt(question, priors.history), configPath, verifyCommands: [], readOnly: true,
        timeoutMs: config.attemptTimeoutMinutes * 60_000, costCeilingUsd: Math.max(0, remaining), bin: input.opencodeBin, isolatedConfigHome: emptyConfigHome, ...(config.sealAgent === true ? { seal: true, hide: [paths.home] } : {}), ...(limits !== undefined ? { limits } : {}),
        ...(metered ? { requestCeiling: Math.max(1, freeCap - freeUsed) } : {}),
        onProgress: (requests: number, cost: number) => emit({ type: "progress", index: i, model: cand.model.id, round: 1, phase: "working", requests, costUsd: cost }),
      });
      rec.costUsd = res.costUsd;
      rec.requests = res.requests;
      rec.tokens = res.tokens;
      if (metered) freeUsed += res.requests;
      const refusal = res.status === "ok" && res.fullText.length > 0 ? input.refuse?.(res.fullText) : undefined;
      if (aborted()) rec.outcome = "interrupted";
      else if (refusal !== undefined) detail = refusal;
      else if (res.status === "ok" && res.fullText.length > 0) {
        rec.outcome = "answered";
        result.answered = true;
        result.text = res.fullText;
        result.model = cand.model.id;
      } else {
        rec.outcome = res.status === "ok" ? "error" : res.status;
        detail = res.status === "ok" ? "it returned no answer" : res.errorText;
      }
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err);
      if (aborted()) rec.outcome = "interrupted";
    } finally {
      rec.seconds = Math.round((Date.now() - started) / 1000);
      appendAttempt(paths.ledger, rec);
      result.attempts.push(rec);
      result.spentUsd += rec.costUsd;
      if (ws) removeWorkspace(ws);
      rmSync(configPath, { force: true });
    }
    emit({ type: "attempt_end", index: i, model: cand.model.id, outcome: rec.outcome, seconds: rec.seconds, requests: rec.requests, costUsd: rec.costUsd, detail: detail.slice(0, 600) });
    log(`  ${rec.outcome === "answered" ? "answered" : rec.outcome.toUpperCase()} after ${rec.seconds}s, ${rec.requests} requests, ${usd(rec.costUsd)}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
  }
  result.interrupted = aborted();
  recordTurns(paths, priors, "ask", input.readOnlyMode === "plan" ? `Plan this, without doing it yet: ${question}` : question, result.answered ? result.text : result.interrupted ? "Stopped before answering." : "No model could answer.", now().toISOString());
  return result;
}
