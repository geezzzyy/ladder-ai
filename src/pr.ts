import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { baseEnv } from "./proc.js";

const run = promisify(execFile);

/**
 * The environment for git and gh here: enough to sign in to the remote, and
 * none of ladder's own secrets (the model API key is in ours).
 */
function prEnv(): NodeJS.ProcessEnv {
  const env = baseEnv();
  for (const k of ["SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

async function sh(cwd: string, bin: string, args: string[]): Promise<string> {
  try {
    return (await run(bin, args, { cwd, env: prEnv(), maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new Error((e.stderr ?? "").trim() || e.message);
  }
}

export interface PullRequestInput {
  projectPath: string;
  patchPath: string;
  runId: string;
  task: string;
  model: string;
  checks: string[];
  /** The GitHub CLI; replaceable so tests need no network. */
  ghBin: string;
}

/** Pure: the title and description of the pull request. */
export function describePullRequest(task: string, model: string, checks: string[]): { title: string; body: string } {
  const first = task.split("\n")[0]?.trim() ?? "";
  const title = first.length > 70 ? `${first.slice(0, 67)}…` : first;
  const body = [task, "", `Written by \`${model}\` through ladder. These checks passed on an isolated copy before this was opened: ${checks.map((c) => `\`${c}\``).join(", ")}.`, "", "Please review it as you would any other change."].join("\n");
  return { title, body };
}

/**
 * Sends a saved result to the remote as a pull request without touching the
 * working folder: the change is committed on a new branch inside a temporary
 * git worktree, pushed, and the worktree removed. Whatever the person has
 * open and uncommitted stays exactly as it is.
 */
export async function openPullRequest(input: PullRequestInput): Promise<{ branch: string; url: string }> {
  const { projectPath, patchPath } = input;
  const branch = `ladder/${input.runId}`;
  const remotes = (await sh(projectPath, "git", ["remote"])).split("\n").filter((r) => r.length > 0);
  if (!remotes.includes("origin")) throw new Error('this project has no remote called "origin" to push to');
  const { title, body } = describePullRequest(input.task, input.model, input.checks);

  const create = async (): Promise<{ branch: string; url: string }> => {
    try {
      const url = await sh(projectPath, input.ghBin, ["pr", "create", "--head", branch, "--title", title, "--body", body]);
      return { branch, url: url.split("\n").pop() ?? url };
    } catch (err) {
      throw new Error(`the change was pushed as the branch "${branch}", but the pull request could not be opened: ${err instanceof Error ? err.message : String(err)}\nPut that right and try again; the branch will be used as it is.`);
    }
  };
  // An earlier try may have pushed the branch and then failed to open the pull request (gh not signed in, say).
  // The branch is named after this one result, so what is there is this change: open the pull request for it.
  if ((await sh(projectPath, "git", ["ls-remote", "--heads", "origin", branch])).length > 0) return create();

  const tree = mkdtempSync(join(tmpdir(), "ladder-pr-"));
  let pushed = false;
  try {
    await sh(projectPath, "git", ["worktree", "add", "-q", "-b", branch, tree, "HEAD"]);
    await sh(tree, "git", ["apply", "--index", patchPath]);
    // The project's git hooks are switched off for these two commands. They would run on a tree holding the
    // model's patch, which nobody has reviewed yet and which may have edited the very files the hooks run.
    const noHooks = ["-c", "core.hooksPath=/dev/null"];
    await sh(tree, "git", [...noHooks, "commit", "-q", "-m", title, "-m", body]);
    await sh(tree, "git", [...noHooks, "push", "-q", "-u", "origin", branch]);
    pushed = true;
  } finally {
    // Removed whatever happened; a branch that never reached the remote is deleted so a retry can reuse the name.
    await sh(projectPath, "git", ["worktree", "remove", "--force", tree]).catch(() => undefined);
    rmSync(tree, { recursive: true, force: true });
    if (!pushed) await sh(projectPath, "git", ["branch", "-D", branch]).catch(() => undefined);
  }
  return create();
}
