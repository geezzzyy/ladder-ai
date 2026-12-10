import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findPages, OPENS_CHECK } from "./pagecheck.js";

export interface Detected {
  verify: string[];
  linkNodeModules: boolean;
  /** Why these checks were chosen, shown to the user so nothing is silently assumed. */
  notes: string[];
}

/**
 * Works out a project's check commands from what is in the folder. Returns
 * an empty list rather than guessing when nothing recognisable is found.
 */
export function detectChecks(projectPath: string): Detected {
  const has = (f: string): boolean => existsSync(join(projectPath, f));
  const notes: string[] = [];

  if (has("package.json")) {
    const pkg = JSON.parse(readFileSync(join(projectPath, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const scripts = pkg.scripts ?? {};
    const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
    const verify: string[] = [];
    if (scripts.typecheck !== undefined) verify.push(`${pm} run typecheck`);
    const test = scripts.test;
    if (test !== undefined && !test.includes("no test specified")) verify.push(pm === "npm" ? "npm test" : `${pm} run test`);
    notes.push(`package manager: ${pm}`);
    if (scripts.typecheck === undefined) notes.push('no "typecheck" script found');
    if (verify.length === 0) {
      // No tests. Next best is that it still builds; failing that, that its pages still open.
      if (scripts.build !== undefined) { verify.push(`${pm} run build`); notes.push("no tests found; checking that it still builds"); }
      else if (has("index.html")) { verify.push(OPENS_CHECK); notes.push("no tests found; checking that its pages open without errors"); }
      else notes.push('no usable "test" script in package.json');
    }
    return { verify, linkNodeModules: true, notes };
  }
  if (has("Cargo.toml")) return { verify: ["cargo test"], linkNodeModules: false, notes: ["Rust project"] };
  if (has("go.mod")) return { verify: ["go vet ./...", "go test ./..."], linkNodeModules: false, notes: ["Go project"] };
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.py")) return { verify: ["python3 -m pytest -q"], linkNodeModules: false, notes: ["Python project; assumes pytest is installed"] };
  const empty = readdirSync(projectPath).every((f) => f.startsWith("."));
  if (empty || findPages(projectPath).length > 0) return { verify: [OPENS_CHECK], linkNodeModules: false, notes: ["no tests found; checking that its pages open without errors"] };
  return { verify: [], linkNodeModules: false, notes: ["could not recognise the project type"] };
}
