import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { NODE_MODULES_CACHES } from "./sandbox.js";
import { promisify } from "node:util";
import { baseEnv } from "./proc.js";

const run = promisify(execFile);
const MAX = 256 * 1024 * 1024;

/** Read-only queries against the user's real repository. */
async function gitReal(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: MAX, env: baseEnv() });
  return stdout;
}

/** Secret-bearing files. Examples and templates are safe and useful to the agent. */
const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|\.envrc|\.dev\.vars|[^/]*\.pem|[^/]*\.key)$/;
const TEST_FILE = /(^|\/)(__tests__|__mocks__|tests?|spec|e2e|cypress)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/;
/** Files that decide what "passing" means. Changing one can turn a failure into a pass. */
const CHECK_CONFIG = /(^|\/)(package\.json|tsconfig[^/]*\.json|(vitest|vite|jest|playwright|eslint|babel)\.config\.[^/]+|\.eslintrc[^/]*|jest\.setup\.[^/]+|pytest\.ini|pyproject\.toml|Makefile|[^/]*\.snap)$|(^|\/)\.github\//;

export const isSecretFile = (path: string): boolean => SECRET_FILE.test(path);
export const isTestFile = (path: string): boolean => TEST_FILE.test(path);
export const isCheckConfig = (path: string): boolean => CHECK_CONFIG.test(path);

/**
 * Finds installed dependency folders, including those of nested packages
 * (e.g. mobile/node_modules), as paths relative to the project root.
 * Depth-limited and never descends into node_modules or hidden folders.
 */
export function findNodeModules(projectPath: string, maxDepth = 3): string[] {
  const found: string[] = [];
  const walk = (rel: string, depth: number): void => {
    for (const entry of readdirSync(join(projectPath, rel), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const child = rel === "" ? entry.name : join(rel, entry.name);
      if (entry.name === "node_modules") found.push(child);
      else if (depth < maxDepth) walk(child, depth + 1);
    }
  };
  walk("", 0);
  return found;
}

export interface Workspace {
  /** Plain files only: there is no .git folder here for model code to tamper with. */
  dir: string;
  /** Git's own data for the copy, kept where the agent and the checks cannot write. */
  gitDir: string;
  /** The real project's commit this copy was taken from. */
  sourceCommit: string;
  /** Secret-looking files committed in the project, left out of the copy. */
  removedSecretFiles: string[];
  /** Committed symbolic links that pointed out of the project, left out of the copy. */
  removedLinks: string[];
}

/**
 * Git for the copy. Its metadata lives outside the working folder, so nothing
 * model-written (a planted .git/config with an external diff tool, a clean
 * filter, a hook) can make these commands execute code. The environment is
 * stripped as well: no API key is ever visible to git.
 */
async function gitWs(ws: Pick<Workspace, "dir" | "gitDir">, ...args: string[]): Promise<string> {
  const { stdout } = await run(
    "git",
    [`--git-dir=${ws.gitDir}`, `--work-tree=${ws.dir}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=ladder", "-c", "user.email=ladder@localhost", ...args],
    { cwd: ws.dir, maxBuffer: MAX, env: baseEnv() },
  );
  return stdout;
}

/**
 * Symbolic links under `dir` whose target is outside it. The agent's own file
 * tools follow links without asking where they lead, so one pointing at, say,
 * an SSH key would hand that file to the model. Dependencies are not looked
 * into: those links are ours (see linkDependencies).
 */
export function outsideLinks(dir: string): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const child = rel === "" ? entry.name : join(rel, entry.name);
      if (entry.isSymbolicLink()) {
        const target = resolve(dirname(join(dir, child)), readlinkSync(join(dir, child)));
        if (target !== dir && !target.startsWith(dir + sep)) found.push(child);
      } else if (entry.isDirectory() && entry.name !== "node_modules") walk(child);
    }
  };
  walk("");
  return found;
}

/**
 * The nearest folder above `dir` that is a git repository, if any. The agent
 * treats a whole enclosing repository as "the project", so its file tools
 * would reach everything in it, not just the copy.
 */
export function enclosingRepo(dir: string): string | undefined {
  for (let at = dirname(resolve(dir)); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return undefined;
  }
}

/**
 * Gives the copy the project's installed dependencies without copying them:
 * a real folder holding one link per package. The folder being real is the
 * point. Test runners write their caches into it (node_modules/.vite and the
 * like), and those writes must land in the copy; through a single link to
 * the whole folder they would land in the real project, where planted files
 * would be run the next time the person starts their own dev server.
 */
function linkDependencies(from: string, to: string): void {
  mkdirSync(to);
  for (const name of readdirSync(from)) {
    if (!NODE_MODULES_CACHES.includes(name)) symlinkSync(join(from, name), join(to, name));
  }
}

/**
 * Makes an isolated copy of the project's last commit for one attempt.
 *
 * Only the files of that one commit are copied, into a folder with a fresh,
 * single-commit history. History is deliberately left behind: a secret that
 * was ever committed would otherwise be one `git log -p` away. Untracked
 * files, which is where .env files normally live, are never copied.
 */
export async function createWorkspace(projectPath: string, root: string, name: string, linkNodeModules: boolean): Promise<Workspace> {
  if (!existsSync(join(projectPath, ".git"))) throw new Error(`${projectPath} is not a git repository`);
  mkdirSync(root, { recursive: true });
  const dir = join(root, name);
  const gitDir = join(root, `${name}.git`);
  const ws: Workspace = { dir, gitDir, sourceCommit: "", removedSecretFiles: [], removedLinks: [] };
  removeWorkspace(ws);
  try {
    ws.sourceCommit = (await gitReal(projectPath, "rev-parse", "HEAD")).trim();
    // "--" stops a project path that begins with "-" being read as an option.
    await run("git", ["clone", "--quiet", "--local", "--no-hardlinks", "--depth", "1", "--", pathToFileURL(projectPath).href, dir], { env: baseEnv(), maxBuffer: MAX });
    const tracked = (await gitReal(dir, "ls-files", "-z")).split("\0").filter((f) => f.length > 0);
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    ws.removedSecretFiles = tracked.filter(isSecretFile);
    for (const f of ws.removedSecretFiles) rmSync(join(dir, f), { force: true });
    ws.removedLinks = outsideLinks(dir);
    for (const f of ws.removedLinks) rmSync(join(dir, f), { force: true });

    await run("git", ["init", "--quiet", "--bare", gitDir], { env: baseEnv() });
    if (linkNodeModules) {
      const links = findNodeModules(projectPath).filter((rel) => existsSync(dirname(join(dir, rel))));
      for (const rel of links) linkDependencies(join(projectPath, rel), join(dir, rel));
      appendFileSync(join(gitDir, "info", "exclude"), "\nnode_modules\n");
    }
    // -f: the base must hold every tracked file, even one a .gitignore rule would now skip.
    await gitWs(ws, "add", "-A", "-f");
    await gitWs(ws, "commit", "--quiet", "--allow-empty", "-m", "base");
    return ws;
  } catch (err) {
    removeWorkspace(ws);
    throw err;
  }
}

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Lines added and removed; both 0 for binary files. */
  added: number;
  removed: number;
}

export interface Changes {
  files: string[];
  /** One entry per changed file, for showing a reviewable summary. */
  details: FileChange[];
  /** Tests that existed before and were edited, renamed or deleted. */
  alteredTests: string[];
  /** Changed files that define the checks themselves (scripts, runner config, snapshots). */
  alteredCheckConfig: string[];
  patch: string;
}

/** Pure: reads `git diff --name-status -z` output (status, then one or two NUL-separated paths). */
export function parseNameStatus(stdout: string): Omit<Changes, "patch" | "details"> & { statuses: Map<string, FileChange["status"]> } {
  const statuses = new Map<string, FileChange["status"]>();
  const files: string[] = [];
  const alteredTests: string[] = [];
  const alteredCheckConfig: string[] = [];
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++] ?? "";
    if (status.length === 0) continue;
    const original = parts[i++];
    if (original === undefined) break;
    const renamed = status.startsWith("R") || status.startsWith("C") ? parts[i++] : undefined;
    const current = renamed ?? original;
    files.push(current);
    statuses.set(current, status.startsWith("A") ? "added" : status.startsWith("D") ? "deleted" : renamed !== undefined ? "renamed" : "modified");
    if (!status.startsWith("A") && isTestFile(original)) alteredTests.push(original);
    for (const f of new Set([original, current])) if (isCheckConfig(f)) alteredCheckConfig.push(f);
  }
  return { files, alteredTests, alteredCheckConfig, statuses };
}

/** Pure: reads `git diff --numstat -z` output into line counts per current path. */
export function parseNumstat(stdout: string): Map<string, { added: number; removed: number }> {
  const counts = new Map<string, { added: number; removed: number }>();
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const [a, r, path] = (parts[i] ?? "").split("\t");
    if (a === undefined || r === undefined || path === undefined) continue;
    // A rename has an empty path here, followed by the old and new names.
    const current = path.length > 0 ? path : parts[(i += 2)];
    if (current === undefined) break;
    // Binary files report "-" for both counts.
    counts.set(current, { added: Number(a) || 0, removed: Number(r) || 0 });
  }
  return counts;
}

/** Everything changed in the copy, including new files, as one patch against its base. */
export async function collectChanges(ws: Workspace): Promise<Changes> {
  await gitWs(ws, "add", "-A");
  const { statuses, ...status } = parseNameStatus(await gitWs(ws, "diff", "--cached", "--name-status", "-z", "HEAD"));
  const counts = parseNumstat(await gitWs(ws, "diff", "--cached", "--numstat", "-z", "HEAD"));
  const patch = await gitWs(ws, "diff", "--cached", "--binary", "HEAD");
  const details = status.files.map((path): FileChange => ({ path, status: statuses.get(path) ?? "modified", added: counts.get(path)?.added ?? 0, removed: counts.get(path)?.removed ?? 0 }));
  return { ...status, details, patch };
}

/**
 * Brings an earlier result from the same conversation into the copy, so a
 * follow-up builds on it. With `intoBase` the change becomes part of the
 * starting point (for results the user has already applied to the real
 * project); otherwise it stays as a pending change that the next patch will
 * include. Returns false, changing nothing, if the patch no longer fits.
 */
export async function applyInWorkspace(ws: Workspace, patchPath: string, intoBase: boolean): Promise<boolean> {
  try {
    await gitWs(ws, "apply", "--check", patchPath);
  } catch {
    return false; // Already part of the last commit, or the project has moved on.
  }
  await gitWs(ws, "apply", patchPath);
  if (intoBase) {
    await gitWs(ws, "add", "-A");
    await gitWs(ws, "commit", "--quiet", "--allow-empty", "-m", "earlier result");
  }
  return true;
}

/** Number of tracked or untracked changes not yet committed in the real project. */
export async function uncommittedCount(projectPath: string): Promise<number> {
  return (await gitReal(projectPath, "status", "--porcelain")).split("\n").filter((l) => l.length > 0).length;
}

/** Checks a patch applies cleanly, then applies it. Nothing is written if the check fails. */
export async function applyPatch(projectPath: string, patchPath: string): Promise<void> {
  await gitReal(projectPath, "apply", "--check", patchPath);
  await gitReal(projectPath, "apply", patchPath);
}

/** Takes an applied patch back out of the real project. Refuses, changing nothing, if the files have moved on. */
export async function revertPatch(projectPath: string, patchPath: string): Promise<void> {
  await gitReal(projectPath, "apply", "-R", "--check", patchPath);
  await gitReal(projectPath, "apply", "-R", patchPath);
}

export function removeWorkspace(ws: Pick<Workspace, "dir" | "gitDir">): void {
  rmSync(ws.dir, { recursive: true, force: true });
  rmSync(ws.gitDir, { recursive: true, force: true });
}
