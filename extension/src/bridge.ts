import { execFile, spawn, type ChildProcess } from "node:child_process";
import { isFinal, parseEvent, splitLines, type RunEvent } from "./state";

/**
 * Apps opened from the Dock do not get the PATH your terminal has, so tools
 * installed through nvm or Homebrew (node, ladder, opencode) are invisible to
 * them. This asks your login shell for its PATH once and reuses it.
 */
let shellPath: Promise<string> | undefined;

export function resolveShellPath(): Promise<string> {
  shellPath ??= new Promise((resolve) => {
    const fallback = process.env.PATH ?? "";
    // Windows has no login shell to ask; its apps already get the full PATH.
    if (process.platform === "win32") { resolve(fallback); return; }
    const shell = process.env.SHELL ?? (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
    const mark = "__LADDER_PATH__";
    // Markers isolate the value from anything the shell's start-up files print.
    execFile(shell, ["-ilc", `printf '${mark}%s${mark}' "$PATH"`], { timeout: 8000, encoding: "utf8" }, (err, stdout) => {
      const found = err ? undefined : stdout.split(mark)[1];
      resolve(found !== undefined && found.length > 0 ? `${found}:${fallback}` : fallback);
    });
  });
  return shellPath;
}

async function childEnv(): Promise<NodeJS.ProcessEnv> {
  return { ...process.env, PATH: await resolveShellPath() };
}

export class CliMissingError extends Error {}

/** How to start the engine: a program plus any arguments that come before ladder's own. */
export interface Cli {
  cmd: string;
  pre: string[];
}

/** Runs a ladder command that answers with a single JSON object. */
export async function callJson<T extends { type: string }>(cli: Cli, args: string[], cwd: string, timeoutMs = 60_000): Promise<T> {
  const env = await childEnv();
  return new Promise((resolve, reject) => {
    execFile(cli.cmd, [...cli.pre, ...args], { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return reject(new CliMissingError(`could not find "${cli.cmd}"`));
      const last = stdout.trim().split("\n").pop() ?? "";
      const parsed = parseEvent(last) as unknown as (T | { type: "error"; message: string }) | null;
      if (parsed && parsed.type === "error") return reject(new Error((parsed as { message: string }).message));
      if (parsed) return resolve(parsed as T);
      reject(new Error(stderr.trim() || (err ? err.message : "ladder gave no answer")));
    });
  });
}

export interface RunHandle {
  /** Asks the run to stop cleanly: the agent is ended and its cost is recorded. */
  stop(): void;
  done: Promise<void>;
}

/** Starts `ladder run --json` and delivers its events as they arrive. */
export function startRunProcess(cli: Cli, args: string[], cwd: string, onEvent: (e: RunEvent) => void): Promise<RunHandle> {
  return startProcess(cli, args, cwd, onEvent, isFinal);
}

/**
 * Starts any ladder command that reports as JSON lines. `final` says which
 * event means it finished properly; if none arrives an error event is made up
 * so the caller is never left waiting.
 */
export async function startProcess<E extends { type: string }>(cli: Cli, args: string[], cwd: string, onEvent: (e: E | { type: "error"; message: string }) => void, final: (e: E) => boolean): Promise<RunHandle> {
  const env = await childEnv();
  let child: ChildProcess;
  let sawFinal = false;
  const done = new Promise<void>((resolve) => {
    child = spawn(cli.cmd, [...cli.pre, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let rest = "";
    let stderr = "";
    // Decoded as a stream: a character split across two chunks must not turn into a question mark.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const split = splitLines(rest, chunk);
      rest = split.rest;
      for (const line of split.lines) {
        const event = parseEvent(line) as unknown as E | null;
        if (!event) continue;
        if (event.type === "error" || final(event)) sawFinal = true;
        onEvent(event);
      }
    });
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", (err) => {
      sawFinal = true;
      onEvent({ type: "error", message: (err as NodeJS.ErrnoException).code === "ENOENT" ? `Could not find the "${cli.cmd}" command.` : err.message });
      resolve();
    });
    child.on("close", () => {
      // The process ended without saying how: report that rather than leaving the panel spinning.
      if (!sawFinal) onEvent({ type: "error", message: stderr.trim().split("\n").pop() || "The run ended unexpectedly." });
      resolve();
    });
  });
  return { stop: () => child.kill("SIGINT"), done };
}
