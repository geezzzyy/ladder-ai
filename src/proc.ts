import { spawn } from "node:child_process";
import { openCage, type JobLimits, type LimitHit } from "./limits.js";

const EXIT_GRACE_MS = 150;

/** Process groups currently running, so an interrupt can stop all of them. */
const live = new Set<number>();

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group has already gone (ESRCH), or only un-signalable zombies remain
    // (EPERM on macOS). Either way there is nothing left to stop, and throwing
    // from a timer callback would crash ladder mid-run.
  }
}

/**
 * Kills every child still running. Children are started in their own process
 * groups (so a timeout can take down a whole test runner), which also means
 * Ctrl-C does not reach them: without this an interrupted run would leave an
 * agent running and spending in the background.
 */
export function killAllChildren(): void {
  for (const pid of live) killGroup(pid);
}

export interface ProcResult {
  code: number | null;
  timedOut: boolean;
  /** Set when the caller's onLine handler asked for the process to be stopped. */
  aborted: boolean;
  stdout: string;
  stderr: string;
  /** Set when the command ran into one of its limits (see limits.ts). */
  limit?: LimitHit;
}

export interface ProcOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Called per stdout line; return "stop" to kill the process (e.g. budget exceeded). */
  onLine?: (line: string) => "stop" | void;
  /** Give up if the command prints nothing for this long. A model service that has hung says nothing for ever. */
  idleMs?: number;
  /** Cap on retained output so a chatty test run cannot exhaust memory on an 8 GB machine. */
  maxBytes?: number;
  /** Hold the command to these limits; `watch` names the folders whose size counts as its disk use. Linux only. */
  limits?: JobLimits & { watch: string[] };
}

/**
 * Runs a command with a hard timeout, killing its whole process group.
 * stdin is closed on purpose: `opencode run` blocks forever waiting on an
 * open pipe when it is not attached to a terminal.
 */
export function runProc(cmd: string, args: string[], opts: ProcOptions): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const cage = opts.limits !== undefined ? openCage(opts.limits) : undefined;
    const [bin, argv] = cage !== undefined ? cage.wrap(cmd, args) : [cmd, args];
    const child = spawn(bin, argv, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const max = opts.maxBytes ?? 2_000_000;
    let stdout = "";
    let stderr = "";
    let pending = "";
    let timedOut = false;
    let aborted = false;

    const pid = child.pid;
    if (pid !== undefined) live.add(pid);
    // The cage reaches processes that have left the group as well.
    const kill = (): void => { if (pid !== undefined) killGroup(pid); cage?.kill(); };
    if (cage !== undefined && opts.limits !== undefined) cage.watch(opts.limits.watch, kill);
    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    let quiet: NodeJS.Timeout | undefined;
    const heard = (): void => {
      clearTimeout(quiet);
      if (opts.idleMs !== undefined) quiet = setTimeout(() => { timedOut = true; kill(); }, opts.idleMs);
    };
    heard();

    child.stdout.on("data", (chunk: Buffer) => {
      heard();
      const text = chunk.toString("utf8");
      stdout = (stdout + text).slice(-max);
      if (!opts.onLine || aborted) return;
      pending += text;
      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (opts.onLine(line) === "stop") {
          // Nothing after the stop is passed on: output already buffered must
          // not be counted as work done after the limit was reached.
          aborted = true;
          pending = "";
          kill();
          return;
        }
        nl = pending.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-max); });
    child.on("error", (err) => { clearTimeout(timer); clearTimeout(quiet); cage?.close(); if (pid !== undefined) live.delete(pid); reject(err); });
    // Settle on "exit", not "close": a grandchild that has left the group can
    // hold the output pipe open for ever, and waiting for it would turn a clean
    // pass into a false timeout. After a short grace for buffered output the
    // rest of the group is stopped and the pipes are dropped.
    child.on("exit", (code) => {
      clearTimeout(timer);
      clearTimeout(quiet);
      setTimeout(() => {
        kill();
        if (pid !== undefined) live.delete(pid);
        child.stdout.destroy();
        child.stderr.destroy();
        if (pending.length > 0 && opts.onLine) opts.onLine(pending);
        const limit = cage?.close();
        // Running out of processes only matters if it broke something; a command that coped has passed.
        resolve({ code, timedOut, aborted, stdout, stderr, ...(limit !== undefined && (limit !== "processes" || code !== 0) ? { limit } : {}) });
      }, EXIT_GRACE_MS);
    });
  });
}

/** Only what child tools need. API keys and project secrets never reach verify commands. */
export function baseEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "TERM", "LANG", "LC_ALL", "TMPDIR", "SHELL", "USER", "NVM_DIR", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}
