#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchAccount, loadCatalog, type Account } from "./catalog.js";
import { jobLimits, loadConfig, loadProjects, saveProjects } from "./config.js";
import { Accounts } from "./accounts.js";
import { cpuLimited, limitsUnavailable } from "./limits.js";
import { resendMail, resendSender } from "./mail.js";
import { REPORT_REASONS, Sites } from "./sites.js";
import { AFRICA, UNITS_PER_MAJOR, UNITS_PER_PAYABLE, type Charged } from "./places.js";
import { Rates } from "./rates.js";
import { paystack } from "./paystack.js";
import { OTHER_RAILS, type Rail } from "./rails.js";
import { inside } from "./seal.js";
import { detectChecks } from "./detect.js";
import { endpointModels } from "./endpoints.js";
import { availableModels, buildLineup, nothingReadyMessage, type Lineup } from "./lineup.js";
import { askQuestion, BaselineError, forgetProject, listResults, markApplied, pathsUnder, purgeDiscarded, restoreResult, setAsideResult, updateResult, insideRepoProblem, pruneWorkspaces, recordBaseline, runTask, type Paths, type RunEvent, type SavedResult } from "./engine.js";
import { appendAttempt, freeOpenRouterRequestsToday, readLedger, spentToday, statsFor } from "./ledger.js";
import { loginWithOpenRouter, saveKey } from "./login.js";
import { openPullRequest } from "./pr.js";
import { killAllChildren } from "./proc.js";
import { reserve, reservedByOthers } from "./reserve.js";
import { sandboxAvailable, sandboxHelp, writeSandbox } from "./sandbox.js";
import { runProgram } from "./exec.js";
import { isProgramKind, PROGRAMS } from "./kinds.js";
import { checkName, OPENS_CHECK } from "./pagecheck.js";
import { buildDrawPrompt, findDrawings, findPicture, HOW_MANY, keepPictures, makePhotos, PhotoError, putInProject, type Picture } from "./pictures.js";
import { createLadderServer, type AccountsOptions, type Space } from "./serve.js";
import { adoptFolder, CHAT, createProject, ensureChat, goToVersion, listVersions, projectsFolder, savePoint } from "./starter.js";
import type { AttemptRecord, Config, ProjectConfig } from "./types.js";
import { verify } from "./verify.js";
import { applyPatch, createWorkspace, removeWorkspace, revertPatch, uncommittedCount, findNodeModules } from "./workspace.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Everything per-user lives here; overridable so experiments stay out of the real scoreboard. */
const PATHS: Paths = pathsUnder(process.env.LADDER_HOME ?? join(homedir(), ".ladder"));
const OPENCODE = process.env.LADDER_OPENCODE_BIN ?? "opencode";
const GH = process.env.LADDER_GH_BIN ?? "gh";
const OPENROUTER_URL = process.env.LADDER_OPENROUTER_URL ?? "https://openrouter.ai";

const usd = (v: number): string => (v === 0 ? "free" : `$${v.toFixed(v < 0.1 ? 3 : 2)}`);
const out = (s: string): void => void process.stdout.write(s + "\n");
/** One JSON object per line: the format editor integrations read. */
const emitJson = (o: object): void => void process.stdout.write(JSON.stringify(o) + "\n");

const HELP = `ladder — try coding tasks on the cheapest model first; move up only when the checks fail

  ladder run <project> "<task>" [--start <tier>] [--failing-ok]
                                                   run a task; prints a patch to review
                                                   --start: begin at a higher tier
                                                   --failing-ok: the task is to fix checks that already fail
  ladder chat "<message>"                          talk to the general assistant: questions, writing, explaining
  ladder ask <project> "<question>"                answer a question about the code; changes nothing
  ladder plan <project> "<task>"                   propose how a task would be done; changes nothing
  ladder picture <project> "<description>" [--photo]
                                                   make a few pictures to choose from: drawings, or --photo for photos
  ladder use-picture <project> --id <id> --pick <n>
                                                   save one of them into the project
  ladder versions <project>                        the save points of a project ladder looks after
  ladder back <project> --to <version>             make the project what it was at a save point
  ladder apply <project> [--run <id>]              apply the latest passing result to the project
  ladder undo <project> [--run <id>]               take the last applied result back out
  ladder pr <project> [--run <id>]                 open a pull request for a result (needs the gh command)
  ladder discard <project> --run <id>              throw a saved result away (kept for a week)
  ladder restore <project> [--run <id>]            bring a discarded result back
  ladder login [--limit <usd>]                     connect your OpenRouter account in the browser
  ladder logout                                    forget the saved OpenRouter key
  ladder status [--path <folder>]                  project, spend and results waiting, for a folder
  ladder new "<name>" [--allow-free]               start a new web project; nothing needs to exist first
  ladder new "<name>" --kind python|javascript     start a program instead: it comes with a test, and needs nothing installed
  ladder exec <project> [--input "<text>"]         run that program, sealed off, and show what it prints
  ladder add <path> [--name <n>] [--allow-free]    register a project (detects its checks)
                                                   --init: the folder is not in git yet; let ladder look after its history
  ladder allow-free <project> [--off]              let free models see this project's code, or stop them
  ladder remove <project> [--delete-files]         stop using a project with ladder; --delete-files also deletes
                                                   a project that ladder created
  ladder rename <project> "<new name>"             change the name a project is shown under
  ladder list                                      registered projects
  ladder doctor <project>                          confirm a project's checks pass on a clean copy
  ladder models [<project>]                        each model: free or its price, ready or why not; what is left today
  ladder stats                                     spend, free quota and pass rate per model
  ladder serve [--port <n>] [--host <address>] [--jobs <n>]
                                                   open the web app, for a phone or any browser (default: this computer only)
  ladder clean                                     delete leftover working copies

Where ladder is run for other people and they can publish:
  ladder sites                                     every published site and whose it is
  ladder reports [--all]                           what visitors have reported; --all includes those dealt with
  ladder reports --dismiss <site>                  mark a site's reports as dealt with, leaving it up
  ladder takedown <site> "<why>"                   take a site off the internet; its owner is shown why
  ladder takedown <site> --undo                    put it back

Where people can pay:
  ladder refunds [--all]                           who has asked for their unused balance back
  ladder refund <id> [--less <amount>]             send it back through Paystack, to the payments it came from;
                                                   --less keeps that much back, in the person's currency (the fee, say)
  ladder refund <id> --decline "<why>"             return it to their balance instead

<project> is a registered name, or "." when you are inside a registered project.
Options, placed straight after the command: --json (machine-readable output), --config <file>,\n--thread <id> (continue a conversation: run and ask remember earlier messages and build on earlier results).\nAlso: --help, --version`;

function loadEnv(): void {
  // Patches and conversations here hold private code; other accounts on the machine have no business reading them.
  try {
    if (existsSync(PATHS.home)) chmodSync(PATHS.home, 0o700);
  } catch {
    // Not ours to change (a shared or read-only folder): carry on as before.
  }
  for (const file of [join(PATHS.home, ".env"), join(ROOT, ".env")]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

function apiKey(): string | undefined {
  const k = process.env.OPENROUTER_API_KEY;
  return k !== undefined && k.length > 0 && !k.includes("replace-me") ? k : undefined;
}

function resolveConfigPath(explicit: string | undefined): string {
  if (explicit !== undefined) return explicit;
  if (process.env.LADDER_CONFIG !== undefined) return process.env.LADDER_CONFIG;
  const own = join(PATHS.home, "config.json");
  return existsSync(own) ? own : join(ROOT, "ladder.config.json");
}

function findProject(projects: Record<string, ProjectConfig>, arg: string): [string, ProjectConfig] {
  const named = projects[arg];
  if (named) return [arg, named];
  const target = existsSync(arg) ? realpathSync(resolve(arg)) : undefined;
  for (const [name, p] of Object.entries(projects)) {
    if (target !== undefined && existsSync(p.path) && realpathSync(p.path) === target) return [name, p];
  }
  const known = Object.keys(projects);
  throw new Error(`unknown project "${arg}". ${known.length > 0 ? `Registered: ${known.join(", ")}` : "None registered yet"}. Add one with: ladder add <path>`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined) throw new Error(`${name} needs a value`);
  args.splice(i, 2);
  return v;
}

function bool(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

/** One live status line on a terminal; silent when output is piped or logged. */
function makeProgress(): { update: (s: string) => void; clear: () => void } {
  if (!process.stderr.isTTY) return { update: () => undefined, clear: () => undefined };
  const clear = (): void => void process.stderr.write("\r\x1b[2K");
  return { update: (s) => { clear(); process.stderr.write(`  … ${s.slice(0, (process.stderr.columns ?? 80) - 6)}`); }, clear };
}

/** Turns a progress event into the one-line live status shown in a terminal. */
function progressText(e: Extract<RunEvent, { type: "progress" }>): string {
  const name = e.model.split("/").pop() ?? e.model;
  return e.phase === "checking" ? `${name}: running checks` : `${name}: round ${e.round}, ${e.requests} requests, ${usd(e.costUsd)}`;
}

/** Today's numbers and the ladder as it stands for one project (or for any project, when none is given). */
async function lineupFor(config: Config, project: { name: string; allowFree: boolean } | undefined, refresh: boolean): Promise<{ account: Account; models: Awaited<ReturnType<typeof loadCatalog>>; all: ReturnType<typeof availableModels>; lineup: Lineup; spentTodayUsd: number; budgetLeftUsd: number }> {
  const key = apiKey();
  const [models, account] = await Promise.all([loadCatalog(PATHS.catalog, key !== undefined, refresh, OPENCODE), key !== undefined ? fetchAccount(key, OPENROUTER_URL) : Promise.resolve<Account>({})]);
  const records = readLedger(PATHS.ledger);
  const spentTodayUsd = spentToday(records, new Date());
  const budgetLeftUsd = Math.max(0, config.budget.perDayUsd - spentTodayUsd);
  const all = availableModels(config, models.models, process.env, account);
  const lineup = buildLineup({
    config, models: all, allowFree: project?.allowFree ?? true,
    stats: (model) => statsFor(records, project?.name ?? "", model),
    freeRequestsToday: account.freeQuota?.used ?? freeOpenRouterRequestsToday(records, new Date()),
    freeDailyCap: account.freeQuota?.limit ?? config.openRouterFreeDailyRequests,
    budgetUsd: Math.min(config.budget.perTaskUsd, budgetLeftUsd),
  });
  return { account, models, all, lineup, spentTodayUsd, budgetLeftUsd };
}

/** A message to the general assistant: an ordinary question, asked of a project that holds nothing. */
async function cmdChat(config: Config, args: string[], json: boolean, threadId: string | undefined): Promise<void> {
  if (args.join(" ").trim().length === 0) throw new Error('usage: ladder chat "<message>"');
  const projects = loadProjects(PATHS.projects);
  if (projects[CHAT] === undefined || !existsSync(projects[CHAT].path)) {
    // Free models are allowed: nothing of a project's is sent, only what the person types.
    // Every project must name a check. Nothing is ever changed here, so this one is never run.
    saveProjects(PATHS.projects, { ...projects, [CHAT]: { path: await ensureChat(projectsFolder()), verify: ["true"], allowFree: true, managed: true, title: "Chat" } });
  }
  await cmdRun(config, [CHAT, ...args], json, threadId ?? "chat", "ask", true);
}

async function cmdRun(config: Config, args: string[], json: boolean, threadId: string | undefined, mode: "run" | "ask" | "plan" | "picture", chat = false): Promise<void> {
  const ask = mode !== "run";
  // Options are read only from the ends, so the task text may itself contain them.
  const atEdge = (name: string): boolean => args[0] === name || args[1] === name || args[args.length - 1] === name || args[args.length - 2] === name;
  const startTier = atEdge("--start") ? flag(args, "--start") : undefined;
  const failingOk = atEdge("--failing-ok") ? bool(args, "--failing-ok") : false;
  const photo = mode === "picture" && atEdge("--photo") ? bool(args, "--photo") : false;
  const [projectArg, ...taskWords] = args;
  const task = taskWords.join(" ").trim();
  if (projectArg === undefined || task.length === 0) throw new Error(ask ? `usage: ladder ${mode} <project> "<${mode === "plan" ? "task" : mode === "picture" ? "description" : "question"}>"` : 'usage: ladder run <project> "<task>" [--start <tier>] [--failing-ok]');
  const [name, project] = findProject(loadProjects(PATHS.projects), projectArg);

  // A run starts from the last save point, so anything the person edited by hand has to be in it.
  if (project.managed === true) await savePoint(project.path, "Your own changes");

  const ctx = await lineupFor(config, { name, allowFree: project.allowFree }, false);
  if (mode === "picture" && photo) return await photos(config, name, task, ctx, json);
  // Said here, in terms of what to do about it, before any working copy is made.
  if (ctx.lineup.ready === 0) throw new Error(nothingReadyMessage(ctx.lineup));
  const quota = ctx.account.freeQuota;

  const progress = json ? { update: (): void => undefined, clear: (): void => undefined } : makeProgress();
  const controller = new AbortController();
  let interrupts = 0;
  const onSignal = (): void => {
    interrupts += 1;
    progress.clear();
    if (interrupts > 1) { killAllChildren(); process.exit(130); } // A second Ctrl-C means "now", skipping cleanup.
    process.stderr.write("\nStopping: ending the agent and cleaning up (Ctrl-C again to force)…\n");
    controller.abort();
    killAllChildren();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Closing the terminal window: without this the agent would carry on spending with nothing watching its budget.
  process.on("SIGHUP", onSignal);

  const common = {
    config, projectName: name, project, task, catalog: ctx.all, paths: PATHS, opencodeBin: OPENCODE,
    log: (line: string): void => { if (!json) { progress.clear(); out(line); } },
    onEvent: (e: RunEvent): void => { if (json) emitJson(e); else if (e.type === "progress") progress.update(progressText(e)); },
    signal: controller.signal,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(startTier !== undefined ? { startTier } : {}),
    ...(quota ? { quota } : {}),
  };
  if (ask) {
    let answer;
    try {
      answer = await askQuestion(mode === "picture"
        ? { ...common, prompt: buildDrawPrompt(task), refuse: (reply) => { const f = findDrawings(reply); return f.drawings.length > 0 ? undefined : `it did not draw anything usable${f.problems[0] !== undefined ? `: ${f.problems[0]}` : ""}`; } }
        : { ...common, readOnlyMode: chat ? "chat" : mode === "plan" ? "plan" : "ask" });
    } finally {
      progress.clear();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    process.exitCode = answer.interrupted ? 130 : answer.answered ? 0 : 1;
    if (mode === "picture") {
      showPictures(name, task, findDrawings(answer.text).drawings.map((svg): Picture => ({ ext: "svg", data: Buffer.from(svg) })), { model: answer.model, spentUsd: answer.spentUsd, interrupted: answer.interrupted }, json);
      return;
    }
    if (json) emitJson({ type: "answer", answered: answer.answered, interrupted: answer.interrupted, text: answer.text, model: answer.model, spentUsd: answer.spentUsd });
    else out(answer.answered ? `\n${answer.text}\n\n(${answer.model}, ${usd(answer.spentUsd)})` : answer.interrupted ? "\nStopped." : "\nNo model could answer.");
    return;
  }

  let result;
  try {
    result = await runTask({ ...common, failingBaselineOk: failingOk });
  } finally {
    progress.clear();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  // Where ladder keeps the history, a change that works is kept at once: it is one step to take back out.
  let kept = false;
  if (result.passed && result.saved && project.managed === true) {
    try {
      await savePoint(project.path, "Your own changes");
      await applyPatch(project.path, result.saved.patchPath);
      markApplied(PATHS, result.saved);
      await savePoint(project.path, task);
      result.saved = { ...result.saved, applied: true };
      kept = true;
    } catch {
      // The files were edited while the model worked. The change stays waiting, to be applied by hand.
    }
  }

  process.exitCode = result.interrupted ? 130 : result.passed ? 0 : 1;
  if (json) {
    emitJson({ type: "result", passed: result.passed, interrupted: result.interrupted, spentUsd: result.spentUsd, saved: result.saved ?? null });
    return;
  }
  if (result.interrupted) { out(`\nInterrupted. Spent ${usd(result.spentUsd)}. Nothing was changed in ${project.path}.`); return; }
  if (!result.passed || result.saved === undefined) { out(`\nNo model passed. Total spent: ${usd(result.spentUsd)}. Nothing was changed in ${project.path}.`); return; }
  out(`\nChanged files (${result.saved.files.length}):`);
  for (const f of result.saved.files) out(`  ${f.path}  (${f.status}, +${f.added} −${f.removed})`);
  if (result.alteredTests.length > 0) {
    out("\nWARNING: existing tests were edited or removed. Check they were not weakened to pass:");
    for (const f of result.alteredTests) out(`  ${f}`);
  }
  if (result.alteredCheckConfig.length > 0) {
    out("\nWARNING: files that define the checks were changed (scripts, runner config or snapshots). A pass may not mean what it should:");
    for (const f of result.alteredCheckConfig) out(`  ${f}`);
  }
  if (result.saved.summary !== undefined) out(`\n${result.saved.summary}`);
  if ((result.saved.blanks ?? []).length > 0) out(`\nStill blank, for you to fill in: ${(result.saved.blanks ?? []).join(", ")}`);
  if (kept) { out(`\nKept as a new version. To take it back out: ladder undo ${name}\nTotal spent on this task: ${usd(result.spentUsd)}`); return; }
  out(`\nPatch:   ${result.saved.patchPath}`);
  out(`Review:  git -C "${project.path}" apply --stat "${result.saved.patchPath}"`);
  out(`Apply:   ladder apply ${name}`);
  out(`Total spent on this task: ${usd(result.spentUsd)}`);
}

/** An inexpensive image model that can send WebP, the smallest to download. */
const DEFAULT_PHOTOS = { model: "meta/muse-image", usdEach: 0.01 };
const PICTURES = join(PATHS.home, "pictures");

/** Keeps a set of pictures and says how to choose one. */
function showPictures(project: string, request: string, pictures: Picture[], run: { model: string; spentUsd: number; interrupted: boolean }, json: boolean): void {
  const set = pictures.length > 0 ? keepPictures(PICTURES, project, request, pictures, new Date()) : undefined;
  if (json) { emitJson({ type: "pictures", made: set !== undefined, interrupted: run.interrupted, id: set?.id ?? null, count: pictures.length, kind: pictures[0]?.ext ?? null, model: run.model, spentUsd: run.spentUsd }); return; }
  if (!set) { out(run.interrupted ? "\nStopped." : "\nNo model could make that picture."); return; }
  out(`\n${pictures.length} to choose from (${run.model}, ${usd(run.spentUsd)}):`);
  for (const f of set.files) out(`  ${join(PICTURES, project, set.id, f)}`);
  out(`\nUse one:  ladder use-picture ${project} --id ${set.id} --pick 1`);
}

/** Photos come from an image model, and are paid for, so what they will cost is checked first. */
async function photos(config: Config, name: string, request: string, ctx: Awaited<ReturnType<typeof lineupFor>>, json: boolean): Promise<void> {
  const key = apiKey();
  if (key === undefined) throw new Error("photos need an OpenRouter account connected (ladder login). Drawings do not.");
  const { model, usdEach } = config.photos ?? DEFAULT_PHOTOS;
  const expected = usdEach * HOW_MANY;
  if (ctx.account.creditUsd !== undefined && ctx.account.creditUsd < expected) throw new Error(`photos need OpenRouter credit: about $${expected.toFixed(2)} for ${HOW_MANY}. Add some at openrouter.ai/credits, or ask for a drawing, which can be free.`);
  const left = Math.min(config.budget.perTaskUsd, ctx.budgetLeftUsd - reservedByOthers(PATHS.run));
  if (expected > left) throw new Error(`${HOW_MANY} photos would cost about $${expected.toFixed(2)}, which is over what is left of your budget ($${Math.max(0, left).toFixed(2)}).`);

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const release = reserve(PATHS.run, expected);
  const started = Date.now();
  const id = `openrouter/${model}`;
  const rec: AttemptRecord = {
    ts: new Date().toISOString(), runId: `photo-${Date.now().toString(36)}`, project: name, task: request, model: id, tier: "photos", free: false,
    outcome: "error", costUsd: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, requests: 1, seconds: 0, rounds: 1,
  };
  if (json) {
    emitJson({ type: "plan", budgetUsd: left, candidates: [{ model: id, tier: "photos", free: false, estCostUsd: expected }] });
    emitJson({ type: "attempt_start", index: 0, model: id });
  }
  let made: Picture[] = [];
  let detail = "";
  try {
    const r = await makePhotos({ baseUrl: OPENROUTER_URL, key, model, prompt: request, count: HOW_MANY, usdEach, signal: controller.signal });
    made = r.photos;
    rec.costUsd = r.costUsd;
    rec.outcome = made.length > 0 ? "answered" : "error";
    if (made.length === 0) detail = "The picture service sent nothing usable.";
  } catch (err) {
    if (!(err instanceof PhotoError)) throw err;
    detail = err.message;
    if (controller.signal.aborted) rec.outcome = "interrupted";
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    rec.seconds = Math.round((Date.now() - started) / 1000);
    appendAttempt(PATHS.ledger, rec);
    release();
  }
  if (json) emitJson({ type: "attempt_end", index: 0, model: id, outcome: rec.outcome, seconds: rec.seconds, requests: 1, costUsd: rec.costUsd, detail });
  if (made.length === 0 && !controller.signal.aborted) throw new Error(detail);
  showPictures(name, request, made, { model: id, spentUsd: rec.costUsd, interrupted: controller.signal.aborted }, json);
}

async function cmdVersions(args: string[], json: boolean): Promise<void> {
  if (args[0] === undefined) throw new Error("usage: ladder versions <project>");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  if (project.managed !== true) throw new Error(`${name} keeps its own history. Use git there.`);
  const versions = await listVersions(project.path);
  if (json) { emitJson({ type: "versions", versions }); return; }
  for (const v of versions) out(`${v.id.slice(0, 8)}  ${v.at.slice(0, 16).replace("T", " ")}  ${v.title}`);
}

async function cmdBack(args: string[], json: boolean): Promise<void> {
  const to = flag(args, "--to");
  if (args[0] === undefined || to === undefined) throw new Error("usage: ladder back <project> --to <version>");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  if (project.managed !== true) throw new Error(`${name} keeps its own history. Use git there.`);
  if (reservedByOthers(PATHS.run) > 0) throw new Error("a task is running. Wait for it to finish first.");
  const changed = await goToVersion(project.path, to);
  if (json) emitJson({ type: "back", changed });
  else out(changed ? "Done. That is itself a new version, so you can go back from it too." : "The project is already like that.");
}

async function cmdUsePicture(args: string[], json: boolean): Promise<void> {
  const id = flag(args, "--id");
  const pick = Number(flag(args, "--pick"));
  if (args[0] === undefined || id === undefined || !Number.isInteger(pick)) throw new Error("usage: ladder use-picture <project> --id <id> --pick <n>");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  const picture = findPicture(PICTURES, name, id, pick);
  if (!picture) throw new Error("that picture is no longer saved");
  if (project.managed === true) await savePoint(project.path, "Your own changes");
  const path = putInProject(project.path, picture);
  if (project.managed === true) await savePoint(project.path, `Add ${path}`);
  if (json) emitJson({ type: "picture_used", id, pick, path });
  else out(`Saved as ${path} in ${project.path}.${project.managed === true ? "" : " Commit it before asking ladder to use it."}`);
}

/** Picks a saved result by run id, or the newest one not yet applied. */
function pickResult(name: string, runId: string | undefined): SavedResult {
  const results = listResults(PATHS, name);
  const found = runId !== undefined ? results.find((r) => r.runId === runId) : results.find((r) => !r.applied);
  if (!found) throw new Error(runId !== undefined ? `no saved result ${runId} for ${name}` : `no unapplied result for ${name}. Run a task first.`);
  return found;
}

async function cmdApply(args: string[], json: boolean): Promise<void> {
  const runId = flag(args, "--run");
  if (args[0] === undefined) throw new Error("usage: ladder apply <project> [--run <id>]");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  const result = pickResult(name, runId);
  if (result.applied) throw new Error(`result ${result.runId} has already been applied`);
  if (project.managed === true) await savePoint(project.path, "Your own changes");
  try {
    await applyPatch(project.path, result.patchPath);
  } catch (err) {
    throw new Error(`the patch does not apply cleanly, so nothing was changed. The project has probably moved on since the run.\n${(err as { stderr?: string }).stderr ?? String(err)}\nTry: git -C "${project.path}" apply --3way "${result.patchPath}"`);
  }
  markApplied(PATHS, result);
  if (project.managed === true) await savePoint(project.path, result.task);
  if (json) emitJson({ type: "applied", runId: result.runId, files: result.files.map((f) => f.path) });
  else out(`Applied ${result.files.length} file(s) to ${project.path}. ${project.managed === true ? `To take them back out: ladder undo ${name}` : "The changes are uncommitted: review with git diff, then commit."}`);
}

async function cmdUndo(args: string[], json: boolean): Promise<void> {
  const runId = flag(args, "--run");
  if (args[0] === undefined) throw new Error("usage: ladder undo <project> [--run <id>]");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  const results = listResults(PATHS, name);
  const result = runId !== undefined ? results.find((r) => r.runId === runId) : results.find((r) => r.applied);
  if (!result) throw new Error(runId !== undefined ? `no saved result ${runId} for ${name}` : `nothing has been applied to ${name}, so there is nothing to undo`);
  if (!result.applied) throw new Error(`result ${result.runId} was never applied`);
  if (project.managed === true) await savePoint(project.path, "Your own changes");
  try {
    await revertPatch(project.path, result.patchPath);
  } catch (err) {
    throw new Error(`the change cannot be taken back out cleanly, so nothing was touched. The files have been edited or committed since it was applied.\n${err instanceof Error ? err.message : String(err)}`);
  }
  updateResult(PATHS, result, { applied: false });
  if (project.managed === true) {
    await savePoint(project.path, `Undo: ${result.task}`);
    // Not left waiting: the next message must not build on what was just taken out.
    setAsideResult(PATHS, { ...result, applied: false }, new Date());
  }
  if (json) emitJson({ type: "undone", runId: result.runId, files: result.files.map((f) => f.path) });
  else out(`Took ${result.files.length} file change(s) back out of ${project.path}. The result is kept; "ladder apply ${name} --run ${result.runId}" puts it back.`);
}

async function cmdPr(args: string[], json: boolean): Promise<void> {
  const runId = flag(args, "--run");
  if (args[0] === undefined) throw new Error("usage: ladder pr <project> [--run <id>]");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  const result = pickResult(name, runId);
  if (result.prUrl !== undefined) throw new Error(`a pull request is already open for this result: ${result.prUrl}`);
  const pr = await openPullRequest({ projectPath: project.path, patchPath: result.patchPath, runId: result.runId, task: result.task, model: result.model, checks: project.verify.map(checkName), ghBin: GH });
  updateResult(PATHS, result, { prUrl: pr.url });
  if (json) emitJson({ type: "pr", runId: result.runId, branch: pr.branch, url: pr.url });
  else out(`Opened ${pr.url}\nBranch ${pr.branch}. Your working folder was not touched.`);
}

async function cmdLogin(args: string[], json: boolean): Promise<void> {
  const limitText = flag(args, "--limit");
  const limitUsd = limitText !== undefined ? Number(limitText) : undefined;
  if (limitUsd !== undefined && !(Number.isFinite(limitUsd) && limitUsd > 0)) throw new Error("--limit must be an amount in dollars, such as 5");
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const key = await loginWithOpenRouter({
      baseUrl: OPENROUTER_URL, timeoutMs: 5 * 60_000, signal: controller.signal, ...(limitUsd !== undefined ? { limitUsd } : {}),
      onUrl: (url) => {
        if (json) { emitJson({ type: "login_url", url }); return; }
        out(`Opening your browser to connect OpenRouter. If nothing opens, go to:\n\n  ${url}\n\nWaiting…`);
        const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
        // Failing to open a browser is not an error: the address is printed above.
        spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
      },
    });
    const envPath = join(PATHS.home, ".env");
    saveKey(envPath, key);
    // The key itself is never printed or put in JSON output.
    if (json) emitJson({ type: "logged_in" });
    else out(`Connected. The key is saved in ${envPath}, readable only by you.`);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function cmdLogout(json: boolean): void {
  saveKey(join(PATHS.home, ".env"), undefined);
  if (json) emitJson({ type: "logged_out" });
  else out("The saved OpenRouter key was removed from this machine. To cancel the key itself, delete it at openrouter.ai/settings/keys.");
}

/** Whether the OpenCode command can be started at all; an editor uses this to offer installing it. */
function opencodeInstalled(): Promise<boolean> {
  return new Promise((done) => {
    execFile(OPENCODE, ["--version"], { timeout: 20_000 }, (err) => done(err === null));
  });
}

function cmdDiscard(args: string[], json: boolean): void {
  const runId = flag(args, "--run");
  if (args[0] === undefined || runId === undefined) throw new Error("usage: ladder discard <project> --run <id>");
  const [name] = findProject(loadProjects(PATHS.projects), args[0]);
  const result = pickResult(name, runId);
  const now = new Date();
  setAsideResult(PATHS, result, now);
  purgeDiscarded(PATHS, name, now);
  if (json) emitJson({ type: "discarded", runId });
  else out(`Discarded result ${runId}. The project was not touched. To bring it back within a week: ladder restore ${name} --run ${runId}`);
}

function cmdRestore(args: string[], json: boolean): void {
  const runId = flag(args, "--run");
  if (args[0] === undefined) throw new Error("usage: ladder restore <project> [--run <id>]");
  const [name] = findProject(loadProjects(PATHS.projects), args[0]);
  const result = restoreResult(PATHS, name, runId);
  if (!result) throw new Error(runId !== undefined ? `result ${runId} can no longer be brought back. Discarded results are kept for a week.` : `${name} has no discarded result to bring back`);
  if (json) emitJson({ type: "restored", runId: result.runId });
  else out(`Brought back result ${result.runId}. It is waiting for your review again.`);
}

/**
 * Everything an editor panel needs to draw itself for one folder: whether the
 * folder is a registered project, today's spend and free allowance, and any
 * results waiting to be applied.
 */
async function cmdStatus(config: Config, args: string[], json: boolean): Promise<void> {
  const path = flag(args, "--path") ?? ".";
  const projects = loadProjects(PATHS.projects);
  let project: { name: string; path: string; allowFree: boolean; verify: string[] } | null = null;
  try {
    const [name, p] = findProject(projects, path);
    project = { name, path: p.path, allowFree: p.allowFree, verify: p.verify.map(checkName) };
  } catch {
    project = null; // Simply not registered; the caller offers to add it.
  }
  const key = apiKey();
  const ctx = await lineupFor(config, project ? { name: project.name, allowFree: project.allowFree } : undefined, false);
  const quota = ctx.account.freeQuota;
  const status = {
    type: "status",
    project,
    isGitRepo: existsSync(join(resolve(path), ".git")),
    keySet: key !== undefined,
    opencodeInstalled: await opencodeInstalled(),
    endpoints: config.endpoints.map((e) => ({ name: e.name, private: e.private, models: e.models.length })),
    sandbox: config.sandbox,
    // Null when the sandbox works (or is switched off); otherwise what to do about it on this system.
    sandboxProblem: config.sandbox !== "off" && !sandboxAvailable() ? sandboxHelp() : insideRepoProblem(PATHS) ?? null,
    spentTodayUsd: ctx.spentTodayUsd,
    dayBudgetUsd: config.budget.perDayUsd,
    perTaskUsd: config.budget.perTaskUsd,
    creditUsd: ctx.account.creditUsd ?? null,
    lineup: ctx.lineup,
    tiers: config.ladder.map((t) => t.name),
    photosUsd: (config.photos ?? DEFAULT_PHOTOS).usdEach * HOW_MANY,
    freeQuota: quota ?? null,
    pending: project ? listResults(PATHS, project.name).filter((r) => !r.applied).slice(0, 5) : [],
  };
  if (json) { emitJson(status); return; }
  out(project ? `${project.name}: ${project.path}` : "This folder is not a registered project.");
  out(`Spent today: ${usd(status.spentTodayUsd)} of $${status.dayBudgetUsd.toFixed(2)}`);
  if (quota) out(`Free requests today: ${quota.used} of ${quota.limit}`);
  out(`Results waiting: ${status.pending.length}`);
}

function cmdAllowFree(args: string[], json: boolean): void {
  const off = bool(args, "--off");
  if (args[0] === undefined) throw new Error("usage: ladder allow-free <project> [--off]");
  const projects = loadProjects(PATHS.projects);
  const [name, project] = findProject(projects, args[0]);
  projects[name] = { ...project, allowFree: !off };
  saveProjects(PATHS.projects, projects);
  if (json) emitJson({ type: "allow_free", name, allowFree: !off });
  else out(off ? `Free models are now off for ${name}.` : `Free models are now ALLOWED on ${name}. Their providers may log or train on the code they are sent.`);
}

/** Starts a project from nothing but a name. */
async function cmdNew(args: string[], json: boolean): Promise<void> {
  const allowFree = bool(args, "--allow-free");
  const asked = flag(args, "--kind") ?? "page";
  const kind = asked === "javascript" ? "node" : asked;
  if (kind !== "page" && !isProgramKind(kind)) throw new Error("--kind must be page, python or javascript");
  const title = args.join(" ").trim();
  if (title.length === 0) throw new Error('usage: ladder new "<name>" [--kind page|python|javascript] [--allow-free]');
  const projects = loadProjects(PATHS.projects);
  const made = await createProject(title, projectsFolder(), (n) => projects[n] !== undefined, kind);
  const checks = kind === "page" ? { verify: [OPENS_CHECK] } : { verify: PROGRAMS[kind].verify, kind };
  saveProjects(PATHS.projects, { ...loadProjects(PATHS.projects), [made.name]: { path: made.path, ...checks, allowFree, managed: true, title: title.replace(/\s+/g, " ") } });
  if (json) { emitJson({ type: "created", name: made.name, allowFree, kind }); return; }
  out(`Created "${made.name}" in ${made.path}`);
  out(`Next: ladder run ${made.name} "Describe what you want to build"`);
  if (kind !== "page") out(`      ladder exec ${made.name}        (runs it and shows what it prints)`);
}

/** Runs a program project once, sealed off, and shows what it printed. */
async function cmdExec(config: Config, args: string[], json: boolean): Promise<void> {
  const input = flag(args, "--input") ?? process.env.LADDER_EXEC_INPUT ?? "";
  if (args[0] === undefined) throw new Error('usage: ladder exec <project> [--input "<what to type in>"]');
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  const done = await runProgram(name, project, config, PATHS, input);
  if (json) { emitJson({ type: "ran", ...done }); return; }
  if (done.output.length > 0) out(done.output);
  if (done.ended.length > 0) { process.stderr.write(done.ended + "\n"); process.exitCode = 1; }
}

async function cmdAdd(args: string[], json: boolean): Promise<void> {
  const nameFlag = flag(args, "--name");
  const allowFree = bool(args, "--allow-free");
  const init = bool(args, "--init");
  if (args[0] === undefined) throw new Error("usage: ladder add <path> [--name <n>] [--allow-free] [--init]");
  const path = realpathSync(resolve(args[0]));
  const isNew = !existsSync(join(path, ".git"));
  if (isNew && !init) throw new Error(`${path} has no history yet. Add --init and ladder will look after that for you; or, if you use git yourself, run "git init" and commit first.`);
  const name = (nameFlag ?? basename(path)).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const projects = loadProjects(PATHS.projects);
  if (projects[name]) throw new Error(`a project named "${name}" is already registered (${projects[name].path}). Use --name to choose another.`);
  const found = detectChecks(path);
  if (!json) for (const n of found.notes) out(`  ${n}`);
  if (found.verify.length === 0) throw new Error(`could not work out how to check this project. Add it by hand to ${PATHS.projects} with a "verify" command list.`);
  if (isNew) await adoptFolder(path); // Last, so that a folder that cannot be registered is left as it was.
  projects[name] = { path, verify: found.verify, allowFree, linkNodeModules: found.linkNodeModules, ...(isNew ? { managed: true } : {}) };
  saveProjects(PATHS.projects, projects);
  if (json) { emitJson({ type: "added", name, verify: found.verify, allowFree }); return; }
  out(`Registered "${name}": checks = ${found.verify.map(checkName).join(" && ")}; free models ${allowFree ? "ALLOWED (prompts may be logged or trained on)" : "off"}.`);
  out(`Next: ladder doctor ${name}`);
}

function cmdRemove(args: string[], json: boolean): void {
  const deleteFiles = bool(args, "--delete-files");
  if (args[0] === undefined) throw new Error("usage: ladder remove <project> [--delete-files]");
  const projects = loadProjects(PATHS.projects);
  const [name, project] = findProject(projects, args[0]);
  if (reservedByOthers(PATHS.run) > 0) throw new Error("a task is running. Wait for it to finish, then remove the project.");
  if (deleteFiles) {
    // Only a folder ladder itself made, in the place it makes them: never a folder someone pointed it at.
    const parent = existsSync(projectsFolder()) ? realpathSync(projectsFolder()) : projectsFolder();
    const path = existsSync(project.path) ? realpathSync(project.path) : project.path;
    if (project.managed !== true || path === parent || !inside(parent, path)) throw new Error(`ladder did not create ${project.path}, so it will not delete it. Leave out --delete-files to stop using it with ladder; the folder stays as it is.`);
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    forgetProject(PATHS, name);
    rmSync(join(PICTURES, name), { recursive: true, force: true });
  }
  delete projects[name];
  saveProjects(PATHS.projects, projects);
  if (json) { emitJson({ type: "removed", name, deletedFiles: deleteFiles }); return; }
  out(deleteFiles ? `Deleted "${name}" and its files.` : `Unregistered "${name}". The project itself was not touched.`);
}

function cmdRename(args: string[], json: boolean): void {
  const title = args.slice(1).join(" ").trim().replace(/\s+/g, " ");
  if (args[0] === undefined || title.length === 0) throw new Error('usage: ladder rename <project> "<new name>"');
  if (title.length > 80) throw new Error("that name is too long; use up to 80 characters");
  const projects = loadProjects(PATHS.projects);
  const [name, project] = findProject(projects, args[0]);
  // Only what is shown changes. The name it is filed under stays, so its conversation, results and versions stay with it.
  saveProjects(PATHS.projects, { ...projects, [name]: { ...project, title } });
  if (json) { emitJson({ type: "renamed", name, title }); return; }
  out(`"${name}" is now shown as "${title}".`);
}

function cmdList(): void {
  const projects = Object.entries(loadProjects(PATHS.projects));
  if (projects.length === 0) { out("No projects registered. Add one with: ladder add <path>"); return; }
  for (const [name, p] of projects) out(`${name}\n  ${p.path}\n  checks: ${p.verify.map(checkName).join(" && ")}\n  free models: ${p.allowFree ? "allowed" : "off"}`);
}

/** "$0.04 in / $0.25 out per 1M tokens", or what is known of it. */
function priceText(m: Lineup["tiers"][number]["models"][number]): string {
  if (m.free) return "FREE";
  if (m.inputUsdPerM === null || m.outputUsdPerM === null) return "price unknown";
  return `about ${usd(m.typicalTaskUsd)} a task  ($${m.inputUsdPerM.toFixed(2)} in / $${m.outputUsdPerM.toFixed(2)} out per 1M tokens)`;
}

async function cmdModels(config: Config, args: string[], json: boolean): Promise<void> {
  const found = args[0] !== undefined ? findProject(loadProjects(PATHS.projects), args[0]) : undefined;
  const project = found ? { name: found[0], allowFree: found[1].allowFree } : undefined;
  const ctx = await lineupFor(config, project, true);
  const { account, lineup } = ctx;
  if (json) {
    emitJson({ type: "models", project: project?.name ?? null, lineup, freeQuota: account.freeQuota ?? null, creditUsd: account.creditUsd ?? null, spentTodayUsd: ctx.spentTodayUsd, dayBudgetUsd: config.budget.perDayUsd, perTaskUsd: config.budget.perTaskUsd, stale: ctx.models.stale === true });
    return;
  }
  if (ctx.models.stale) out(`Could not refresh prices; using the copy saved ${ctx.models.fetchedAt}.\n`);
  out("Today");
  if (apiKey() === undefined) out("  OpenRouter           not connected: only models that need no key will run. Connect with: ladder login");
  if (account.freeQuota) out(`  Free requests left   ${Math.max(0, account.freeQuota.limit - account.freeQuota.used)} of ${account.freeQuota.limit}  (free models are limited by requests a day, not tokens; resets at midnight UTC)`);
  if (account.creditUsd !== undefined) out(`  OpenRouter credit    ${account.creditUsd > 0 ? `$${account.creditUsd.toFixed(2)}` : "none: paid models will not run. Add credit at openrouter.ai/credits"}`);
  out(`  Ladder budget left   $${ctx.budgetLeftUsd.toFixed(2)} of $${config.budget.perDayUsd.toFixed(2)} today, at most $${config.budget.perTaskUsd.toFixed(2)} a task`);
  const width = Math.max(...lineup.tiers.flatMap((t) => t.models.map((m) => m.id.length)), 10);
  for (const tier of lineup.tiers) {
    out(`\n${tier.name}`);
    for (const m of tier.models) {
      const record = m.attempts > 0 ? `  passed ${m.passes}/${m.attempts} here` : "";
      out(`  ${m.ready ? (m.standby ? "·" : "✓") : "✗"} ${m.id.padEnd(width)}  ${priceText(m)}${record}${m.ready ? (m.standby ? "  — standing by" : "") : `  — ${m.reason}`}`);
    }
  }
  out(`\n✓ tried first   · ready, standing by (each tier tries its best ${config.modelsPerTier} first)   ✗ cannot run now`);
  out(`${lineup.ready} of ${lineup.total} models ready${project ? ` for ${project.name}` : " (for a project that allows free models; add a project name to check one)"}.`);
  const listed = new Set(lineup.tiers.flatMap((t) => t.models.map((m) => m.id)));
  const unlisted = endpointModels(config.endpoints, process.env).filter((m) => !listed.has(m.id));
  if (unlisted.length > 0) {
    out("\nModels on your own endpoints that are not in any tier of the ladder, so they are never tried:");
    for (const m of unlisted) out(`  ${m.id}`);
  }
}

async function cmdStats(config: Config): Promise<void> {
  const records = readLedger(PATHS.ledger);
  const key = apiKey();
  const quota = key !== undefined ? (await fetchAccount(key, OPENROUTER_URL)).freeQuota : undefined;
  out(`Spent today: ${usd(spentToday(records, new Date()))} of $${config.budget.perDayUsd.toFixed(2)}`);
  out(quota ? `Free OpenRouter requests today: ${quota.used} of ${quota.limit} (from OpenRouter)` : `Free OpenRouter requests today: ${freeOpenRouterRequestsToday(records, new Date())} of ${config.openRouterFreeDailyRequests} (local count)`);
  if (records.length === 0) { out("\nNo attempts recorded yet."); return; }
  for (const project of [...new Set(records.map((r) => r.project))]) {
    out(`\n${project}:`);
    const mine = records.filter((r) => r.project === project);
    for (const model of [...new Set(mine.map((r) => r.model))]) {
      const s = statsFor(records, project, model);
      const infra = mine.filter((r) => r.model === model && ["error", "timeout", "over_budget", "interrupted"].includes(r.outcome)).length;
      const total = mine.filter((r) => r.model === model).reduce((sum, r) => sum + r.costUsd, 0);
      out(`  ${model}: passed ${s.passes}/${s.attempts}, avg ${usd(s.avgCostUsd)}, total ${usd(total)}${infra > 0 ? `, ${infra} errored/timed out/stopped` : ""}`);
    }
  }
}

async function cmdDoctor(config: Config, args: string[], json: boolean): Promise<void> {
  // With --json only the verdict is printed, as one object, for the editor panel.
  const say = json ? (): void => undefined : out;
  if (args[0] === undefined) throw new Error("usage: ladder doctor <project>");
  const [name, project] = findProject(loadProjects(PATHS.projects), args[0]);
  say(`OpenRouter key: ${apiKey() !== undefined ? "set" : "NOT set (only OpenCode's built-in free models will run)"}`);
  say(`Free models on ${name}: ${project.allowFree ? "allowed" : "off"}`);
  const sandboxed = config.sandbox !== "off";
  const inRepo = insideRepoProblem(PATHS);
  if (inRepo !== undefined) throw new Error(inRepo);
  if (sandboxed && !sandboxAvailable()) throw new Error(`the sandbox cannot be started here. ${sandboxHelp()}`);
  say(`Sandbox: ${sandboxed ? (config.sandbox === "relaxed" ? "relaxed" : "on") : "OFF — model-written code would run unconfined"}`);
  const dirty = await uncommittedCount(project.path);
  if (dirty > 0) say(`Note: ${dirty} uncommitted change(s) will not be seen by the agent; it works from the last commit.`);

  const ws = await createWorkspace(project.path, PATHS.workspaces, `${name}-doctor`, project.linkNodeModules === true);
  const sb = sandboxed ? writeSandbox(PATHS.run, `${name}-doctor`, { workspace: ws.dir, projectPath: project.path, extraRead: config.sandboxAllowRead, relaxed: config.sandbox === "relaxed" }, findNodeModules(project.path).map((p) => join(project.path, p))) : undefined;
  try {
    if (ws.removedSecretFiles.length > 0) say(`WARNING: secret-looking files are committed to git and were withheld from the copy: ${ws.removedSecretFiles.join(", ")}`);
    say(`Running checks on a clean copy of commit ${ws.sourceCommit.slice(0, 8)}${sandboxed ? ", inside the sandbox" : ""}: ${project.verify.map(checkName).join(" && ")}`);
    const started = Date.now();
    const v = await verify(ws.dir, project.verify, config.verifyTimeoutMinutes * 60_000, sb?.profilePath);
    const secs = Math.round((Date.now() - started) / 1000);
    if (v.passed) {
      recordBaseline(PATHS, name, ws, project, sandboxed);
      say(`Baseline PASSES in ${secs}s. This project is ready.`);
      if (json) emitJson({ type: "doctor", passed: true, seconds: secs, checks: project.verify });
      return;
    }
    say(`Baseline FAILS in ${secs}s on \`${checkName(v.failedCommand ?? "?")}\`${v.timedOut ? " (timed out)" : ""}. Until this passes, no attempt can be verified.`);
    if (sandboxed) say('If the failure is "Operation not permitted" or a blocked network call, the checks need something the sandbox denies; see README "Sandbox". Setting "sandbox": "relaxed" in the config allows more.');
    if (ws.removedLinks.length > 0) say(`Links that point outside the project were left out of the copy: ${ws.removedLinks.join(", ")}`);
    say("\n" + v.output.slice(-3000));
    if (json) emitJson({ type: "doctor", passed: false, seconds: secs, checks: project.verify, failedCommand: v.failedCommand ?? "", timedOut: v.timedOut, output: v.output.slice(-1500) });
    process.exitCode = 1;
  } finally {
    removeWorkspace(ws);
    if (sb) { rmSync(sb.profilePath, { force: true }); rmSync(sb.shellPath, { force: true }); }
  }
}

/**
 * Serves the web app. Each task is run by starting this same program again,
 * exactly as the editor panel does, so the web app can do nothing the command
 * line cannot.
 */
/** One person's folder on a ladder run for other people: the same layout as a personal ladder, one each. */
function spaceAt(home: string, configPath: string): Space {
  const paths = pathsUnder(home);
  return {
    projects: () => loadProjects(paths.projects),
    results: (project) => listResults(paths, project),
    feedsDir: join(home, "feeds"),
    picturesDir: join(home, "pictures"),
    spending: () => readLedger(paths.ledger),
    env: { LADDER_HOME: home, LADDER_PROJECTS_DIR: join(home, "projects"), LADDER_CONFIG: configPath },
  };
}

/** Everything `ladder serve` needs to take strangers in, or an error saying what is missing. Nothing here has a safe fallback. */
function hostedAccounts(config: Config, configPath: string): AccountsOptions {
  const hosted = config.hosted;
  if (hosted === undefined) throw new Error("config.hosted is not set");
  if (config.sealAgent !== true) throw new Error('running ladder for other people needs "sealAgent": true in the config: without it a stranger\'s request could read this machine\'s files.');
  if (jobLimits(config) === undefined) throw new Error('running ladder for other people needs job limits; remove "limits": "off" from the config.');
  if (config.sandbox !== "on") throw new Error('running ladder for other people needs "sandbox": "on" in the config.');
  // Both the seal and the checks' sandbox empty out the home folder, which is what keeps one person's files from another's job.
  if (!inside(realpathSync(homedir()), existsSync(PATHS.home) ? realpathSync(PATHS.home) : PATHS.home)) throw new Error(`running ladder for other people needs its records inside the home folder of the user it runs as, and ${PATHS.home} is not. Unset LADDER_HOME, or point it inside ${homedir()}.`);
  const key = process.env.RESEND_API_KEY;
  if (hosted.publicUrl !== undefined && (key === undefined || hosted.mailFrom === undefined)) throw new Error(`sign-in codes are sent by email, and that is not set up: put RESEND_API_KEY in ${join(PATHS.home, ".env")} and "mailFrom" in config.hosted.`);
  if (key === undefined || hosted.mailFrom === undefined) out("Sign-in codes will be printed here instead of emailed (no RESEND_API_KEY or mailFrom): for trying it out on this computer only.");
  const payKey = process.env.PAYSTACK_SECRET_KEY;
  if (hosted.payments === "paystack" && (payKey === undefined || !payKey.startsWith("sk_"))) throw new Error(`taking payments needs your Paystack secret key: put PAYSTACK_SECRET_KEY in ${join(PATHS.home, ".env")}.`);
  if (hosted.payments === "paystack" && payKey?.startsWith("sk_test_")) out("Payments are in Paystack's TEST mode: no real money moves.");
  const people = join(PATHS.home, "people");
  // Made here, before anything is served, so that a missing key stops the start and not somebody's payment.
  const other = hosted.otherPayments !== undefined ? OTHER_RAILS[hosted.otherPayments]?.(process.env) : undefined;
  if (other !== undefined) out(`People outside ${hosted.paystackCountries !== undefined ? hosted.paystackCountries.join(", ") : "Africa"} pay through ${other.name}; everyone else through Paystack.`);
  const rates = hosted.chargeUsd === true ? new Rates(join(PATHS.home, "rates.json")) : undefined;
  rates?.keepFresh();
  if (hosted.chargeUsd === true) out(`People who say they are outside Nigeria are charged in US dollars${hosted.payments === "paystack" ? " (dollars must be enabled for your business at Paystack, or their payments will fail)" : ""}, and shown prices in their own currency at the day's rate.`);
  if (hosted.sitesDomain !== undefined) out(`People can publish their pages at <name>.${hosted.sitesDomain}${hosted.sitesIndexed === true ? "" : ', hidden from search engines ("sitesIndexed": true shows them)'}.${hosted.reportsTo === undefined || key === undefined || hosted.mailFrom === undefined ? ' Reports about them are not emailed (set "reportsTo"); read them with: ladder reports' : ""}`);
  const mail = key !== undefined && hosted.mailFrom !== undefined ? resendMail(key, hosted.mailFrom) : undefined;
  const reportsTo = hosted.reportsTo;
  const tell = mail !== undefined && reportsTo !== undefined ? (subject: string, text: string): Promise<void> => mail(reportsTo, subject, text) : undefined;
  return {
    // A dollar unit is a hundredth of a cent; nairaPerUsd / 100 is how many kobo that is.
    store: new Accounts(join(PATHS.home, "people.db"), { freeDailyKobo: Math.round(hosted.freeDailyNaira * 100), freeDailyTotalKobo: Math.round(hosted.freeDailyTotalNaira * 100), ...(hosted.chargeUsd === true ? { usd: { freeDailyUnits: Math.round((hosted.freeDailyNaira / hosted.nairaPerUsd) * UNITS_PER_MAJOR.USD), koboPerUnit: hosted.nairaPerUsd / 100 } } : {}) }),
    ...(hosted.chargeUsd === true ? { usd: { unitsPerUsd: UNITS_PER_MAJOR.USD * hosted.margin, amountsUnits: hosted.topUpUsd.map((n) => n * UNITS_PER_MAJOR.USD) } } : {}),
    ...(rates !== undefined ? { showRate: (currency: string) => rates.of(currency), stop: () => rates.stop() } : {}),
    sendCode: key !== undefined && hosted.mailFrom !== undefined ? resendSender(key, hosted.mailFrom) : async (email, code) => { out(`Sign-in code for ${email}: ${code}`); },
    // The id is ours (see accounts.ts), never anything a person typed, so it is safe as a folder name.
    space: (id) => spaceAt(join(people, id), configPath),
    erase: (id) => {
      // The one place ladder deletes a whole folder of someone's work, so the name is checked to be an account's and nothing else.
      if (!/^[0-9a-f]{24}$/.test(id)) throw new Error("not an account id");
      rmSync(join(people, id), { recursive: true, force: true, maxRetries: 3 });
    },
    koboPerUsd: hosted.nairaPerUsd * 100 * hosted.margin,
    ...(hosted.termsUrl !== undefined || hosted.privacyUrl !== undefined ? { links: { ...(hosted.termsUrl !== undefined ? { terms: hosted.termsUrl } : {}), ...(hosted.privacyUrl !== undefined ? { privacy: hosted.privacyUrl } : {}) } } : {}),
    ...(hosted.payments === "paystack" && payKey !== undefined ? { payments: { ...paystack(payKey), amountsKobo: hosted.topUpNaira.map((n) => n * 100) } } : {}),
    ...(other !== undefined ? { otherPayments: { rail: other, amountsUnits: hosted.topUpUsdOther.map((n) => n * UNITS_PER_MAJOR.USD), firstRailCountries: hosted.paystackCountries ?? AFRICA } } : {}),
    ...(hosted.publicUrl !== undefined ? { publicUrl: hosted.publicUrl } : {}),
    ...(hosted.sitesDomain !== undefined ? { sites: { store: new Sites(join(PATHS.home, "people.db"), join(PATHS.home, "sites")), domain: hosted.sitesDomain, indexed: hosted.sitesIndexed === true, ...(hosted.reportsKeepDays !== undefined ? { keepReportsDays: hosted.reportsKeepDays } : {}), ...(tell !== undefined ? { tell } : {}) } } : {}),
  };
}

/** Money people have asked to have back. Sending it is the one place ladder pays out, so nothing here happens without the operator typing it. */
async function cmdRefunds(cmd: "refunds" | "refund", args: string[], json: boolean): Promise<void> {
  const db = join(PATHS.home, "people.db");
  if (!existsSync(db)) throw new Error(`there are no accounts here (${db} does not exist). Run this as the user the service runs as.`);
  const people = new Accounts(db, { freeDailyKobo: 0, freeDailyTotalKobo: 0 });
  const money = (units: number, currency: Charged): string => `${currency === "USD" ? "$" : "₦"}${(units / UNITS_PER_MAJOR[currency]).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
  try {
    if (cmd === "refunds") {
      const list = people.refunds(bool(args, "--all"));
      if (json) { emitJson({ type: "refunds", refunds: list }); return; }
      if (list.length === 0) out("Nobody is waiting for a refund.");
      for (const r of list) out(`#${r.id}  ${new Date(r.askedAt).toISOString().slice(0, 10)}  ${r.email}  asked for ${money(r.kobo, r.currency)}${r.sentKobo > 0 ? `, ${money(r.sentKobo, r.currency)} sent` : ""}${r.outcome !== undefined ? `  [${r.outcome}${r.note ? `: ${r.note}` : ""}]` : ""}`);
      if (list.some((r) => r.outcome === undefined)) out('\nSend one back:  ladder refund <id>     Turn one down:  ladder refund <id> --decline "<why>"');
      return;
    }
    const why = flag(args, "--decline");
    const lessFlag = flag(args, "--less");
    const id = Number(args[0]);
    const refund = people.refunds().find((r) => r.id === id);
    if (!Number.isInteger(id) || refund === undefined) throw new Error('usage: ladder refund <id> [--less <amount>]   or   ladder refund <id> --decline "<why>". "ladder refunds" lists the ids.');
    if (why !== undefined) {
      if (refund.sentKobo > 0) throw new Error(`part of #${id} has already been sent back, so it cannot be declined. Run "ladder refund ${id}" to finish it.`);
      const back = people.closeRefund(id, 0, why) ?? 0;
      if (json) emitJson({ type: "refund_declined", id, returnedKobo: back });
      else out(`Declined. ${money(back, refund.currency)} is back in ${refund.email}'s balance.`);
      return;
    }
    const naira = (units: number): string => money(units, refund.currency);
    const less = lessFlag === undefined ? 0 : Math.round(Number(lessFlag) * UNITS_PER_MAJOR[refund.currency]);
    const open = refund.kobo - refund.sentKobo;
    if (!Number.isFinite(less) || less < 0 || less >= open) throw new Error(`--less must be an amount in ${refund.currency === "USD" ? "dollars" : "naira"} smaller than the ${naira(open)} still to send`);
    // Money goes back the way it came: each payment through the company that took it.
    const rails = new Map<string, Rail>();
    const railFor = (name: string): Rail => {
      const made = rails.get(name);
      if (made !== undefined) return made;
      let rail: Rail;
      if (name === "paystack") {
        const key = process.env.PAYSTACK_SECRET_KEY;
        if (key === undefined || !key.startsWith("sk_")) throw new Error(`sending money back needs your Paystack secret key: put PAYSTACK_SECRET_KEY in ${join(PATHS.home, ".env")}.`);
        if (key.startsWith("sk_test_") && !json) out("Paystack is in TEST mode: no real money moves.");
        rail = paystack(key);
      } else {
        const make = OTHER_RAILS[name];
        if (make === undefined) throw new Error(`was taken through "${name}", which this version of ladder cannot reach. Send it back from that company's own dashboard`);
        rail = make(process.env);
      }
      rails.set(name, rail);
      return rail;
    };
    let sent = 0;
    const payable = UNITS_PER_PAYABLE[refund.currency];
    for (const part of people.refundParts(id, open - less, payable)) {
      try {
        await railFor(part.rail).refund(part.ref, part.kobo / payable, refund.currency, part.providerRef);
      } catch (err) {
        // What went through stays recorded, so running this again sends only the rest.
        throw new Error(`The refund against payment ${part.ref} did not go through ${part.rail} (${err instanceof Error ? err.message : String(err)}). ${sent > 0 ? `${naira(sent)} was sent before that. ` : ""}Nothing is lost: run "ladder refund ${id}" again when it is put right.`);
      }
      people.refundSent(id, part.ref, part.kobo);
      sent += part.kobo;
    }
    const total = refund.sentKobo + sent;
    const back = people.closeRefund(id, total > 0 ? less : 0, total > 0 ? "" : "There was no payment to send it back to") ?? 0;
    if (json) { emitJson({ type: "refunded", id, sentKobo: total, keptKobo: total > 0 ? less : 0, returnedKobo: back }); return; }
    if (total === 0) out(`Nothing could be sent: ${refund.email} has no payment to send it back to. ${naira(back)} is back in their balance.`);
    else out(`${naira(total)} is on its way back to ${refund.email}; it takes a few working days to arrive.${less > 0 ? ` ${naira(less)} was kept.` : ""}${back > 0 ? ` ${naira(back)} could not be matched to a payment and is back in their balance.` : ""}`);
  } finally {
    people.close();
  }
}

/** The operator's view of what people have published. Works while the server is running: both read the same file. */
function cmdSites(cmd: "sites" | "reports" | "takedown", args: string[], json: boolean): void {
  const db = join(PATHS.home, "people.db");
  if (!existsSync(db)) throw new Error(`nothing has been published from here (${db} does not exist). Run this as the user the service runs as.`);
  const sites = new Sites(db, join(PATHS.home, "sites"));
  const people = new Accounts(db, { freeDailyKobo: 0, freeDailyTotalKobo: 0 });
  const owner = (name: string): string => { const s = sites.byName(name); return s === undefined ? "(site gone)" : (people.emailOf(s.accountId) ?? "(account deleted)"); };
  const when = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  try {
    if (cmd === "sites") {
      const all = sites.all().map((s) => ({ ...s, owner: owner(s.name) }));
      if (json) { emitJson({ type: "sites", sites: all }); return; }
      if (all.length === 0) out("Nothing is published.");
      for (const s of all) out(`${s.name}  ${s.owner}  updated ${when(s.updatedAt)}  ${(s.bytes / 1024).toFixed(0)} KB${s.takenDown !== undefined ? `  TAKEN DOWN: ${s.takenDown}` : ""}`);
    } else if (cmd === "reports") {
      const dismiss = flag(args, "--dismiss");
      if (dismiss !== undefined) {
        const n = sites.settleReports(dismiss);
        if (json) emitJson({ type: "dismissed", site: dismiss, reports: n });
        else out(n > 0 ? `${n} report${n === 1 ? "" : "s"} about ${dismiss} marked as dealt with. The site stays up.` : `There are no open reports about ${dismiss}.`);
        return;
      }
      const reports = sites.reports(bool(args, "--all")).map((r) => ({ ...r, owner: owner(r.site) }));
      if (json) { emitJson({ type: "reports", reports }); return; }
      if (reports.length === 0) out("No open reports.");
      // What a visitor typed is shown with anything that could move the cursor or colour the terminal taken out.
      const plain = (v: string): string => v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
      for (const r of reports) out(`#${r.id}  ${when(r.at)}  ${r.site}${plain(r.page)}  (owner: ${r.owner})${r.open ? "" : "  [dealt with]"}\n    ${REPORT_REASONS[r.reason] ?? r.reason}${r.detail.length > 0 ? `: ${plain(r.detail)}` : ""}`);
      if (reports.some((r) => r.open)) out('\nTake a site down:  ladder takedown <site> "<why>"     Leave it up:  ladder reports --dismiss <site>');
    } else {
      const undo = bool(args, "--undo");
      const name = args[0];
      const why = args.slice(1).join(" ").trim();
      if (name === undefined || (!undo && why.length === 0)) throw new Error('usage: ladder takedown <site> "<why, as its owner will read it>"   or   ladder takedown <site> --undo');
      if (!(undo ? sites.putBack(name) : sites.takeDown(name, why))) throw new Error(undo ? `${name} is not a site that was taken down` : `there is no site called ${name}; "ladder sites" lists them`);
      if (json) emitJson({ type: undo ? "put_back" : "taken_down", site: name });
      else out(undo ? `${name} is public again, and its owner can publish.` : `${name} is off the internet. Its owner (${owner(name)}) is shown why, and cannot publish until you run: ladder takedown ${name} --undo`);
    }
  } finally {
    sites.close();
    people.close();
  }
}

async function cmdServe(args: string[], configFlag: string | undefined): Promise<void> {
  // Found out now, not by the first person's job failing. Each job is its own process and checks again.
  const configPath = resolveConfigPath(configFlag);
  const config = loadConfig(configPath);
  const limits = jobLimits(config);
  if (limits !== undefined) {
    const why = limitsUnavailable();
    if (why !== undefined) throw new Error(`${why}. (Setting "limits": "off" in the config removes the protection.)`);
    out(`Each job is held to ${limits.memoryMb} MB of memory, ${limits.processes} processes and ${limits.diskMb} MB of files${cpuLimited() ? `, and ${limits.cpus} processor core${limits.cpus === 1 ? "" : "s"}` : ""}.`);
    if (!cpuLimited()) out("note: the processor limit cannot be applied here (the cpu controller was not handed to ladder), so a busy job can slow the others.");
  }
  const port = Number(flag(args, "--port") ?? process.env.LADDER_PORT ?? "4477");
  const host = flag(args, "--host") ?? "127.0.0.1";
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be a number from 1 to 65535");
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  mkdirSync(PATHS.run, { recursive: true });
  // Sign-in cookies and people's work must not cross the network in the clear: the proxy in front adds the encryption.
  if (config.hosted !== undefined && !local) throw new Error("a ladder run for other people listens on this computer only (leave out --host) and is reached through an https proxy in front of it; see the README.");
  const accounts = config.hosted !== undefined ? hostedAccounts(config, configPath) : undefined;
  const server = createLadderServer({
    host,
    ...(accounts !== undefined ? { accounts } : {}),
    cli: { cmd: process.execPath, pre: [fileURLToPath(import.meta.url)] },
    webRoot: join(ROOT, "webapp"),
    picturesDir: PICTURES,
    feedsDir: join(PATHS.home, "feeds"),
    jobs: Number(flag(args, "--jobs") ?? process.env.LADDER_JOBS ?? "1") || 1,
    projects: () => loadProjects(PATHS.projects),
    results: (project) => listResults(PATHS, project),
    sessionFile: join(PATHS.run, "web-sessions.json"),
    onCode: (code) => out(`Pairing code: ${code}   (works once; a new one appears here after each use)`),
  });
  if (accounts !== undefined) server.on("close", () => { accounts.store.close(); accounts.sites?.store.close(); accounts.stop?.(); });
  await new Promise<void>((done, fail) => {
    server.once("error", (err: NodeJS.ErrnoException) => fail(err.code === "EADDRINUSE" ? new Error(`port ${port} is already in use. Pick another with --port.`) : err));
    server.listen(port, host, done);
  });
  const everyAddress = host === "0.0.0.0" || host === "::";
  // Someone setting this up for a phone needs the address to type, not "0.0.0.0".
  const lan = Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
  const shown = everyAddress ? (lan.length > 0 ? lan : ["127.0.0.1"]) : [host.includes(":") ? `[${host}]` : host];
  out(`\nLadder is open at ${shown.map((a) => `http://${a}:${port}`).join("  or  ")}`);
  if (accounts !== undefined) out(accounts.publicUrl !== undefined ? `People sign in at ${accounts.publicUrl} with their email address.` : "People sign in with their email address. Set hosted.publicUrl once an https proxy is in front.");
  else if (local) out("Only this computer can reach it. To use it from a phone on the same Wi-Fi: ladder serve --host 0.0.0.0");
  else out("WARNING: other devices on your network can reach this, and the connection is not encrypted.\nUse it only on a network you trust (your home Wi-Fi), never on public Wi-Fi.");
  out("Press Ctrl-C to stop.");
  await new Promise<void>((done) => {
    const stop = (): void => { server.close(); server.closeAllConnections(); done(); };
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, stop);
  });
}

async function main(): Promise<boolean> {
  const args = process.argv.slice(2);
  // Checked first and by hand: on an older Node the failure further down is a baffling stack trace.
  if (Number(process.versions.node.split(".")[0]) < 22) {
    const message = `ladder needs Node.js 22 or newer; this is ${process.versions.node}. Install a current version from nodejs.org.`;
    if (args.includes("--json")) emitJson({ type: "error", message });
    else process.stderr.write(`error: ${message}\n`);
    process.exitCode = 1;
    return false;
  }
  loadEnv();
  // Global options are taken from the front only, so they cannot collide with task text.
  let json = false;
  let configFlag: string | undefined;
  let threadId: string | undefined;
  const [cmd, ...rest] = args;
  while (rest[0] === "--json" || rest[0] === "--config" || rest[0] === "--thread") {
    if (rest[0] === "--json") { json = true; rest.shift(); }
    else if (rest[0] === "--thread") threadId = flag(rest, "--thread");
    else configFlag = flag(rest, "--config");
  }
  if (cmd === "--version" || cmd === "version") {
    out((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version);
    return json;
  }
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") { out(HELP); return json; }
  try {
    // Commands that need no policy config are handled before it is loaded.
    switch (cmd) {
      case "new": await cmdNew(rest, json); return json;
      case "add": await cmdAdd(rest, json); return json;
      case "allow-free": cmdAllowFree(rest, json); return json;
      case "remove": cmdRemove(rest, json); return json;
      case "rename": cmdRename(rest, json); return json;
      case "list": cmdList(); return json;
      case "sites": case "reports": case "takedown": cmdSites(cmd, rest, json); return json;
      case "refunds": case "refund": await cmdRefunds(cmd, rest, json); return json;
      case "apply": await cmdApply(rest, json); return json;
      case "discard": cmdDiscard(rest, json); return json;
      case "restore": cmdRestore(rest, json); return json;
      case "undo": await cmdUndo(rest, json); return json;
      case "versions": await cmdVersions(rest, json); return json;
      case "back": await cmdBack(rest, json); return json;
      case "use-picture": await cmdUsePicture(rest, json); return json;
      case "pr": await cmdPr(rest, json); return json;
      case "login": await cmdLogin(rest, json); return json;
      case "logout": cmdLogout(json); return json;
      case "serve": await cmdServe(rest, configFlag); return json;
      case "clean":
        // A run in another window is using its copy; deleting it would waste what that run has spent.
        if (reservedByOthers(PATHS.run) > 0) throw new Error("a task is running. Wait for it to finish, then clean.");
        out(`Removed ${pruneWorkspaces(PATHS.workspaces, new Date(), 0)} leftover working copies.`); return json;
    }
    const config = loadConfig(resolveConfigPath(configFlag));
    // Set by a ladder that runs for other people: what this person has left to spend. It can only lower the budget.
    const cap = process.env.LADDER_TASK_CAP_USD !== undefined ? Number(process.env.LADDER_TASK_CAP_USD) : undefined;
    if (cap !== undefined && Number.isFinite(cap)) config.budget.perTaskUsd = Math.max(0, Math.min(config.budget.perTaskUsd, cap));
    switch (cmd) {
      case "run": await cmdRun(config, rest, json, threadId, "run"); return json;
      case "ask": await cmdRun(config, rest, json, threadId, "ask"); return json;
      case "chat": await cmdChat(config, rest, json, threadId); return json;
      case "exec": await cmdExec(config, rest, json); return json;
      case "plan": await cmdRun(config, rest, json, threadId, "plan"); return json;
      case "picture": await cmdRun(config, rest, json, undefined, "picture"); return json;
      case "status": await cmdStatus(config, rest, json); return json;
      case "models": await cmdModels(config, rest, json); return json;
      case "stats": await cmdStats(config); return json;
      case "doctor": await cmdDoctor(config, rest, json); return json;
      default: throw new Error(`unknown command "${cmd}". Run: ladder --help`);
    }
  } catch (err) {
    if (!json) throw err;
    // In JSON mode the caller is a program: the failure must arrive as data on stdout.
    emitJson({ type: "error", message: err instanceof Error ? err.message : String(err), baseline: err instanceof BaselineError });
    process.exitCode = err instanceof BaselineError ? 2 : 1;
    return json;
  }
}

main().catch((err: unknown) => {
  if (err instanceof BaselineError) process.exitCode = 2;
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
  if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1;
});
