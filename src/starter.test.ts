import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildChatPrompt } from "./engine.js";
import { adoptFolder, CHAT, createProject, ensureChat, savePoint, slug } from "./starter.js";

let root: string;
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const never = (): boolean => false;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-start-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("slug", () => {
  it("makes a safe name out of whatever was typed", () => {
    expect(slug("Mama's Kitchen — Lagos!")).toBe("mama-s-kitchen-lagos");
    expect(slug("Ọ̀ṣun Café")).toBe("osun-cafe");
    expect(slug("../../etc")).toBe("etc");
    expect(slug("学校")).toBe("my-project");
    expect(slug("x".repeat(90))).toHaveLength(40);
  });
});

describe("createProject", () => {
  it("makes a project that opens and is already saved", async () => {
    const p = await createProject("  Mama's   <Kitchen> ", join(root, "new"), never);
    expect(p.name).toBe("mama-s-kitchen");
    expect(readFileSync(join(p.path, "index.html"), "utf8")).toContain("<h1>Mama's &lt;Kitchen&gt;</h1>");
    expect(git(p.path, "status", "--porcelain")).toBe("");
    expect(git(p.path, "log", "--format=%an: %s")).toBe("Ladder: Start of the project");
  });

  it("never writes over something that is already there", async () => {
    mkdirSync(join(root, "shop"));
    expect((await createProject("Shop", root, never)).name).toBe("shop-2");
    expect((await createProject("Shop", root, (n) => n === "shop-3")).name).toBe("shop-4");
  });

  it("asks for a name", async () => {
    await expect(createProject("   ", root, never)).rejects.toThrow(/name/);
    await expect(createProject("x".repeat(81), root, never)).rejects.toThrow(/too long/);
  });
});

describe("adoptFolder", () => {
  it("saves an ordinary folder without its passwords", async () => {
    writeFileSync(join(root, "index.html"), "<h1>hi</h1>");
    writeFileSync(join(root, ".env"), "SECRET=1");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "x.js"), "");
    await adoptFolder(root);
    expect(git(root, "ls-files").split("\n")).toEqual([".gitignore", "index.html"]);
  });

  it("leaves an existing repository alone", async () => {
    git(root, "init", "-q");
    await adoptFolder(root);
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
  });

  it("refuses a whole home folder, or the folders everyone has in it", async () => {
    await expect(adoptFolder(homedir())).rejects.toThrow(/folder of its own/);
    await expect(adoptFolder("/")).rejects.toThrow(/folder of its own/);
    if (existsSync(join(homedir(), "Documents"))) await expect(adoptFolder(join(homedir(), "Documents"))).rejects.toThrow(/folder of its own/);
  });

  it("refuses a folder inside another repository", async () => {
    git(root, "init", "-q");
    mkdirSync(join(root, "inner"));
    await expect(adoptFolder(join(root, "inner"))).rejects.toThrow(/part of the git repository/);
  });
});

describe("savePoint", () => {
  it("records what changed, once, and runs none of the folder's hooks", async () => {
    const p = await createProject("Shop", root, never);
    writeFileSync(join(p.path, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(p.path, "about.html"), "x");
    expect(await savePoint(p.path, "Add an about page\nwith details")).toBe(true);
    expect(await savePoint(p.path, "again")).toBe(false);
    expect(git(p.path, "log", "-1", "--format=%s")).toBe("Add an about page");
  });
});

describe("the general conversation's folder", () => {
  it("is made once, holds nothing to build on, and has a name no project can be given", async () => {
    const first = await ensureChat(join(root, "new"));
    expect(first).toBe(join(root, "new", CHAT));
    expect(git(first, "status", "--porcelain")).toBe("");
    const made = git(first, "rev-parse", "HEAD");
    expect(await ensureChat(join(root, "new"))).toBe(first);
    expect(git(first, "rev-parse", "HEAD")).toBe(made);
    expect(slug(CHAT)).not.toBe(CHAT);
  });

  it("asks for an answer to the message itself, with what was said before", () => {
    const prompt = buildChatPrompt("And in French?", "Earlier: how do I greet someone in Yoruba?");
    expect(prompt).toContain("And in French?");
    expect(prompt).toContain("how do I greet someone in Yoruba?");
    expect(prompt).toContain("Do not read files, change files or run commands");
  });
});
