import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobLimits } from "./config.js";
import type { Paths } from "./engine.js";
import { PROGRAMS } from "./kinds.js";
import { limitsUnavailable, limitText } from "./limits.js";
import { baseEnv, runProc } from "./proc.js";
import { SANDBOX_ENV, sandboxAvailable, wrap, writeSandbox } from "./sandbox.js";
import type { Config, ProjectConfig } from "./types.js";
import { createWorkspace, removeWorkspace } from "./workspace.js";

/** Long enough for a real program, short enough that a loop with no end is not paid for. */
export const RUN_SECONDS = 20;
/** What is kept of what the program printed. */
export const RUN_OUTPUT_BYTES = 64 * 1024;
/** How much may be typed in for the program to read. */
export const RUN_INPUT_CHARS = 10_000;

const INPUT_FILE = ".ladder-input";

export interface RunOutcome {
  /** What the program printed, with what it printed as errors after it. */
  output: string;
  /** In plain words: how it ended. Empty when it simply finished. */
  ended: string;
  ok: boolean;
  seconds: number;
}

/**
 * Runs a program project once, as it was last saved, and gives back what it
 * printed. The program was written by a model, so it is run the way checks
 * are: on a throwaway copy, in the sandbox, without the network, and held to
 * the job limits. Whatever it writes is thrown away with the copy.
 */
export async function runProgram(name: string, project: ProjectConfig, config: Config, paths: Paths, input: string): Promise<RunOutcome> {
  if (project.kind === undefined) throw new Error("only a Python or JavaScript program made with ladder can be run this way");
  if (input.length > RUN_INPUT_CHARS) throw new Error(`the input is too long; use up to ${RUN_INPUT_CHARS.toLocaleString("en")} characters`);
  const program = PROGRAMS[project.kind];
  const limits = jobLimits(config);
  const why = limits !== undefined ? limitsUnavailable() : undefined;
  if (why !== undefined) throw new Error(why);
  if (config.sandbox !== "off" && !sandboxAvailable()) throw new Error("the sandbox cannot be started here, so the program was not run");

  const id = `${name}-exec-${process.pid}-${Date.now().toString(36)}`;
  const ws = await createWorkspace(project.path, paths.workspaces, id, false);
  const scratch: string[] = [];
  const started = Date.now();
  try {
    writeFileSync(join(ws.dir, INPUT_FILE), input);
    const env = baseEnv();
    env.PYTHONDONTWRITEBYTECODE = "1";
    env.PYTHONUNBUFFERED = "1"; // So that what was printed before a crash or a timeout is not lost.
    env.NO_COLOR = "1";
    const cmd = `${program.run} < ${INPUT_FILE}`;
    let bin = "/bin/sh";
    let args = ["-c", cmd];
    if (config.sandbox !== "off") {
      const stripEnv = config.endpoints.flatMap((e) => (e.apiKeyEnv !== undefined ? [e.apiKeyEnv] : []));
      const box = writeSandbox(paths.run, id, { workspace: ws.dir, projectPath: project.path, extraRead: config.sandboxAllowRead, stripEnv, relaxed: config.sandbox === "relaxed" });
      scratch.push(box.profilePath, box.shellPath);
      Object.assign(env, SANDBOX_ENV);
      [bin, args] = wrap(box.profilePath, "/bin/sh", ["-c", cmd]);
    }
    const res = await runProc(bin, args, { cwd: ws.dir, env, timeoutMs: RUN_SECONDS * 1000, maxBytes: RUN_OUTPUT_BYTES, ...(limits !== undefined ? { limits: { ...limits, watch: [ws.dir] } } : {}) });
    const output = [res.stdout, res.stderr].map((t) => t.replace(/\s+$/, "")).filter((t) => t.length > 0).join("\n").slice(0, RUN_OUTPUT_BYTES);
    const ended = res.limit !== undefined && limits !== undefined ? `It was ${limitText(res.limit, limits)}.`
      : res.timedOut ? `It was stopped after ${RUN_SECONDS} seconds. A program here has to finish by itself.`
      : res.code !== 0 ? `It stopped with an error (exit code ${res.code ?? "none"}).` : "";
    return { output, ended, ok: ended === "", seconds: Math.round((Date.now() - started) / 100) / 10 };
  } finally {
    removeWorkspace(ws);
    for (const f of scratch) rmSync(f, { force: true });
  }
}
