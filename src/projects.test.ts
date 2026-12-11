import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetProject, listResults, pathsUnder, type SavedResult } from "./engine.js";

/**
 * Renaming and removing projects, through the real command line: removing is
 * the one command that deletes a person's work, so what it will and will not
 * delete is checked against real folders.
 */
const HERE = join(__dirname, "..");
let root: string;
let home: string;
let made: string;

// Built afresh: these tests run the program as people do, and an old build would test old behaviour.
beforeAll(() => { execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: HERE }); }, 180_000);

function ladder(...args: string[]): Record<string, unknown> {
  const env = { ...process.env, LADDER_HOME: home, LADDER_PROJECTS_DIR: made, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  try {
    return JSON.parse(execFileSync(process.execPath, [join(HERE, "dist", "cli.js"), ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
  } catch (err) {
    const out = (err as { stdout?: string }).stdout ?? "";
    return JSON.parse(out.trim().split("\n").pop() || '{"type":"error","message":"no answer"}') as Record<string, unknown>;
  }
}
const registered = (): Record<string, { path: string; title?: string }> => JSON.parse(readFileSync(join(home, "projects.json"), "utf8")) as Record<string, { path: string; title?: string }>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-projects-")));
  home = join(root, "home");
  made = join(root, "made");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("a project's name", () => {
  it("is kept as it was written, and can be changed without moving anything", () => {
    expect(ladder("new", "--json", "Mama's Kitchen")).toMatchObject({ type: "created", name: "mama-s-kitchen" });
    expect(registered()["mama-s-kitchen"]?.title).toBe("Mama's Kitchen");
    const path = registered()["mama-s-kitchen"]?.path ?? "";
    expect(ladder("rename", "--json", "mama-s-kitchen", "Mama Put", "Kitchen")).toEqual({ type: "renamed", name: "mama-s-kitchen", title: "Mama Put Kitchen" });
    expect(registered()["mama-s-kitchen"]).toMatchObject({ title: "Mama Put Kitchen", path });
    expect(existsSync(join(path, "index.html"))).toBe(true);
  });

  it("cannot be emptied or made enormous", () => {
    ladder("new", "--json", "Shop");
    expect(ladder("rename", "--json", "shop", "   ").type).toBe("error");
    expect(ladder("rename", "--json", "shop", "x".repeat(81)).type).toBe("error");
    expect(registered().shop?.title).toBe("Shop");
  });
});

describe("removing a project", () => {
  it("deletes one that ladder made, with what ladder kept about it, and leaves the others alone", () => {
    ladder("new", "--json", "Shop");
    ladder("new", "--json", "Shop 2");
    const paths = pathsUnder(home);
    const saved = (project: string): void => {
      mkdirSync(join(paths.patches, `${project}-r1`, "after"), { recursive: true });
      writeFileSync(join(paths.patches, `${project}-r1.patch`), "diff");
      writeFileSync(join(paths.patches, `${project}-r1.json`), JSON.stringify({ runId: "r1", project, patchPath: join(paths.patches, `${project}-r1.patch`), afterDir: join(paths.patches, `${project}-r1`, "after"), at: "2026" } as Partial<SavedResult>));
      mkdirSync(paths.threads, { recursive: true });
      writeFileSync(join(paths.threads, `web-${project}.json`), JSON.stringify({ id: `web-${project}`, project, turns: [] }));
      mkdirSync(join(home, "pictures", project, "set"), { recursive: true });
    };
    saved("shop");
    saved("shop-2");

    expect(ladder("remove", "--json", "shop", "--delete-files")).toEqual({ type: "removed", name: "shop", deletedFiles: true });
    expect(existsSync(join(made, "shop"))).toBe(false);
    expect(Object.keys(registered())).toEqual(["shop-2"]);
    expect(listResults(paths, "shop")).toEqual([]);
    expect(existsSync(join(paths.threads, "web-shop.json"))).toBe(false);
    expect(existsSync(join(home, "pictures", "shop"))).toBe(false);
    // A project whose name merely starts the same way keeps everything.
    expect(existsSync(join(made, "shop-2", "index.html"))).toBe(true);
    expect(listResults(paths, "shop-2")).toHaveLength(1);
    expect(existsSync(join(paths.threads, "web-shop-2.json"))).toBe(true);
    expect(existsSync(join(home, "pictures", "shop-2"))).toBe(true);
  });

  it("never deletes a folder that ladder did not make, only lets go of it", () => {
    const own = join(root, "my-own-work");
    mkdirSync(own);
    writeFileSync(join(own, "index.html"), "<!doctype html><title>mine</title><p>years of work</p>");
    expect(ladder("add", "--json", own, "--init").type).toBe("added");
    expect(String(ladder("remove", "--json", "my-own-work", "--delete-files").message)).toMatch(/did not create/);
    expect(existsSync(join(own, "index.html"))).toBe(true);
    expect(Object.keys(registered())).toEqual(["my-own-work"]);

    expect(ladder("remove", "--json", "my-own-work")).toEqual({ type: "removed", name: "my-own-work", deletedFiles: false });
    expect(readFileSync(join(own, "index.html"), "utf8")).toContain("years of work");
    expect(registered()).toEqual({});
  });

  it("will not delete outside the place ladder makes projects, whatever the record says", () => {
    ladder("new", "--json", "Shop");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "keep");
    // The record tampered with, or the projects folder itself named as a project.
    for (const path of [elsewhere, made, root]) {
      writeFileSync(join(home, "projects.json"), JSON.stringify({ shop: { path, verify: ["ladder:opens"], allowFree: true, managed: true } }));
      expect(String(ladder("remove", "--json", "shop", "--delete-files").message)).toMatch(/did not create/);
    }
    expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
    expect(existsSync(join(made, "shop", "index.html"))).toBe(true);
  });
});

it("forgetting a project that left nothing behind is not an error", () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-projects-")));
  expect(() => forgetProject(pathsUnder(join(root, "nothing-here")), "shop")).not.toThrow();
  rmSync(root, { recursive: true, force: true });
});
