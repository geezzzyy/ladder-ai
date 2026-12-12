import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { PROGRAMS, type ProjectKind } from "./kinds.js";
import { baseEnv } from "./proc.js";

/**
 * Starting a project from nothing. The engine works from git commits, but
 * someone with an idea should not have to know that: everything git needs
 * is done here, and each change they keep becomes a save point.
 */

const run = promisify(execFile);

const GITIGNORE = `# Passwords and keys: never saved into the project's history.
.env
.env.*
!.env.example
.envrc
*.pem
*.key

node_modules/
.DS_Store
`;

const escapeHtml = (v: string): string => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** The page a new project opens with, so there is something to look at before the first change. */
function starterPage(title: string): string {
  const name = escapeHtml(title);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main>
    <h1>${name}</h1>
    <p>Your project starts here. Tell Ladder what to build.</p>
  </main>
</body>
</html>
`;
}

const STARTER_CSS = `* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, sans-serif; line-height: 1.5; color: #1c2420; background: #ffffff; }
main { max-width: 40rem; margin: 0 auto; padding: 2rem 1rem; }
`;

/** Pure: "Mama's Kitchen — Lagos!" becomes "mama-s-kitchen-lagos", safe as a folder and project name. */
export function slug(title: string): string {
  const s = title.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s.length > 0 ? s : "my-project";
}

/**
 * Git with nothing of the machine's own in the way: save points must work
 * for someone who has never set git up, and must not run hooks a folder
 * brought with it.
 */
async function git(dir: string, ...args: string[]): Promise<string> {
  const own = ["-c", "user.name=Ladder", "-c", "user.email=ladder@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  return (await run("git", ["-C", dir, ...own, ...args], { env: baseEnv(), maxBuffer: 32 * 1024 * 1024 })).stdout;
}

/** Where new projects go unless told otherwise. */
export function projectsFolder(): string {
  return process.env.LADDER_PROJECTS_DIR ?? join(homedir(), "ladder-projects");
}

/** Creates a small project, ready for its first task: a web page unless a kind of program is asked for. `taken` are names already in use. */
export async function createProject(title: string, parent: string, taken: (name: string) => boolean, kind: ProjectKind = "page"): Promise<{ name: string; path: string }> {
  const clean = title.trim().replace(/\s+/g, " ");
  if (clean.length === 0) throw new Error("give the project a name");
  if (clean.length > 80) throw new Error("that name is too long; use up to 80 characters");
  const base = slug(clean);
  let name = base;
  for (let n = 2; taken(name) || existsSync(join(parent, name)); n++) name = `${base}-${n}`;
  const path = join(parent, name);
  mkdirSync(parent, { recursive: true });
  mkdirSync(path); // Not recursive: if something appeared here meanwhile, fail rather than write into it.
  if (kind === "page") {
    writeFileSync(join(path, "index.html"), starterPage(clean));
    writeFileSync(join(path, "style.css"), STARTER_CSS);
    writeFileSync(join(path, ".gitignore"), GITIGNORE);
  } else {
    for (const [file, text] of Object.entries(PROGRAMS[kind].files(clean))) writeFileSync(join(path, file), text);
    writeFileSync(join(path, ".gitignore"), GITIGNORE + PROGRAMS[kind].ignore);
  }
  await git(path, "init", "-q", "-b", "main");
  await savePoint(path, "Start of the project");
  return { name, path: realpathSync(path) };
}

/**
 * The name the general conversation is filed under. It is a project like any other underneath, so
 * it has the same memory, limits and charging, but it holds no work and is not listed with the rest.
 * No project a person names can be called this: their names never contain an underscore.
 */
export const CHAT = "_chat";

/** Makes the folder the general conversation runs in, if it is not there yet, and returns where it is. */
export async function ensureChat(parent: string): Promise<string> {
  const path = join(parent, CHAT);
  if (!existsSync(join(path, ".git"))) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "README.md"), "This folder belongs to the general conversation with Ladder AI. Nothing is built here.\n");
    await git(path, "init", "-q", "-b", "main");
    await savePoint(path, "Start");
  }
  return realpathSync(path);
}

const MAX_FILES = 5000;

/** Counts files up to a limit, leaving out what would never be saved. */
function countFiles(dir: string, limit: number): number {
  let n = 0;
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (n > limit) return;
      if (e.name === "node_modules" || e.name === ".git") continue;
      if (e.isDirectory()) walk(join(d, e.name));
      else n++;
    }
  };
  walk(dir);
  return n;
}

/**
 * Puts an existing folder under git so ladder can work on it. Refuses
 * anything that looks like a whole home folder rather than one project:
 * saving that into a history would be slow, huge and private.
 */
export async function adoptFolder(path: string): Promise<void> {
  const dir = realpathSync(resolve(path));
  const home = realpathSync(homedir());
  const shared = ["Desktop", "Documents", "Downloads", "Library", "Pictures", "Music", "Movies"].map((f) => join(home, f));
  if (dir === home || home.startsWith(dir === "/" ? "/" : `${dir}/`) || shared.includes(dir)) {
    throw new Error(`${dir} holds more than one project. Put the project in a folder of its own and use that.`);
  }
  if (existsSync(join(dir, ".git"))) return;
  for (let at = dirname(dir); at !== dirname(at); at = dirname(at)) {
    if (at !== home && existsSync(join(at, ".git"))) throw new Error(`${dir} is part of the git repository at ${at}. Use that folder instead.`);
  }
  if (countFiles(dir, MAX_FILES) > MAX_FILES) throw new Error(`${dir} has more than ${MAX_FILES} files, which is more than one project. Put the project in a folder of its own and use that.`);
  if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), GITIGNORE);
  await git(dir, "init", "-q", "-b", "main");
  await savePoint(dir, "Start of the project");
}

/** Records everything in the folder as it now is. Returns false if there was nothing new. */
export async function savePoint(path: string, message: string): Promise<boolean> {
  await git(path, "add", "-A");
  if ((await git(path, "status", "--porcelain")).trim().length === 0) return false;
  const line = message.split("\n")[0]?.trim() ?? "";
  await git(path, "commit", "-q", "-m", line.length > 0 ? line.slice(0, 100) : "Save point");
  return true;
}

/** A save point, as shown to the person. */
export interface Version {
  id: string;
  at: string;
  title: string;
}

/** The project's save points, newest first. */
export async function listVersions(path: string, limit = 60): Promise<Version[]> {
  const out = await git(path, "log", `-n${limit}`, "--format=%H%x1f%cI%x1f%s");
  return out.split("\n").filter((l) => l.length > 0).map((l) => { const [id = "", at = "", title = ""] = l.split("\x1f"); return { id, at, title }; });
}

/**
 * Makes the project's files what they were at an earlier save point. Nothing
 * is thrown away: going back is itself a new save point, so it can be undone
 * the same way.
 */
export async function goToVersion(path: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,40}$/.test(id)) throw new Error("that is not a version of this project");
  try {
    await git(path, "merge-base", "--is-ancestor", id, "HEAD");
  } catch {
    throw new Error("that is not a version of this project");
  }
  await savePoint(path, "Your own changes");
  const title = (await git(path, "log", "-1", "--format=%s", id)).trim();
  await git(path, "restore", `--source=${id}`, "--staged", "--worktree", "--", ".");
  return savePoint(path, `Back to: ${title.replace(/^(Back to: )+/, "")}`);
}
