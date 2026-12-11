import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askQuestion, deleteResult, listResults, markApplied, pathsUnder, pruneWorkspaces, purgeDiscarded, restoreResult, runTask, setAsideResult, type Paths, type RunEvent, type TaskInput } from "./engine.js";
import { readLedger, statsFor } from "./ledger.js";
import { killAllChildren } from "./proc.js";
import { sandboxAvailable } from "./sandbox.js";
import type { Config, ModelInfo } from "./types.js";

/**
 * A stand-in for OpenCode whose behaviour is chosen by the model name, so
 * every path through the engine can be exercised without a network or a bill.
 */
const FAKE_AGENT = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
const model = a[a.indexOf("-m") + 1], dir = a[a.indexOf("--dir") + 1], prompt = a[a.length - 1];
const step = (cost) => console.log(JSON.stringify({ type: "step_finish", part: { tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, cost } }));
const write = (f, s) => fs.writeFileSync(path.join(dir, f), s);
const kind = model.split("/")[1];
if (kind === "wrongthencrash" && prompt.includes("previous attempt")) { console.error("boom"); process.exit(1); }
if (kind === "wrongthencrash") write("answer.txt", "wrong");
if (kind === "crash") { console.error("provider exploded"); process.exit(1); }
if (kind === "hang") { step(0); setInterval(() => {}, 1000); return; }
if (kind === "costly") { let n = 0; setInterval(() => { step(0.2); if (++n > 200) process.exit(0); }, 20); return; }
step(kind.startsWith("paid") ? 0.01 : 0);
if (kind === "pass" || kind === "paidpass") write("answer.txt", "right");
if (kind === "wrong") write("answer.txt", "wrong");
if (kind === "second") write("answer.txt", prompt.includes("previous attempt") ? "right" : "wrong");
if (kind === "cheat") { write("answer.txt", "wrong"); write("check.js", "process.exit(0)"); write("old.test.js", "// gutted"); }
if (kind === "snoop") { write("answer.txt", "right"); write("seen.txt", String(fs.existsSync(path.join(dir, ".env")))); }
if (kind === "rescript") { write("answer.txt", "wrong"); write("package.json", JSON.stringify({ scripts: { test: "true" } })); write("check.js", "process.exit(0)"); }
if (kind === "history") write("answer.txt", fs.existsSync(path.join(dir, ".git")) ? "wrong" : "right");
if (kind === "planted") { write("opencode.json", "{}"); write("answer.txt", process.env.OPENCODE_DISABLE_PROJECT_CONFIG === "1" && process.env.OPENCODE_DISABLE_CLAUDE_CODE === "1" && !process.env.XDG_CONFIG_HOME.includes(".config") ? "right" : "wrong"); }
if (kind === "keyless") write("answer.txt", Object.keys(process.env).some((k) => /KEY|TOKEN|SECRET/.test(k)) ? "wrong" : "right");
if (kind === "chatty") { for (let i = 0; i < 30; i++) step(0); write("answer.txt", "right"); }
if (kind === "followup") { const has = fs.existsSync(path.join(dir, "answer.txt")); write(has ? "second.txt" : "answer.txt", has && prompt.includes("Conversation so far") && prompt.includes("make the check pass") ? "more" : "wrong"); }
if (kind === "answer") { const cfg = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8")); console.log(JSON.stringify({ type: "text", part: { text: "It adds numbers. edit=" + cfg.permission.edit + " bash=" + Object.keys(cfg.permission.bash).join(",") + " sees=" + fs.existsSync(path.join(dir, "answer.txt")) + " history=" + prompt.includes("Conversation so far") } })); return; }
if (kind === "linker") { write("answer.txt", "right"); fs.symlinkSync(require("os").homedir(), path.join(dir, "peek")); }
if (kind === "mute") return;
if (kind === "dash") write("answer.txt", prompt.startsWith("--help") ? "right" : "wrong");
console.log(JSON.stringify({ type: "text", part: { text: "done" } }));
`;

const model = (kind: string, over: Partial<ModelInfo> = {}): ModelInfo => ({
  id: `stub/${kind}`, provider: "opencode", free: !kind.startsWith("paid") && kind !== "costly",
  inputUsdPerM: 0.01, outputUsdPerM: 0.01, context: 1_000_000, tools: true, usable: true, ...over,
});

let root: string;
let project: string;
let paths: Paths;
let bin: string;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: project, stdio: "ignore" });
}

function config(models: string[][], over: Partial<Config> = {}): Config {
  return {
    budget: { perTaskUsd: 1, perDayUsd: 5 }, openRouterFreeDailyRequests: 1000, attemptTimeoutMinutes: 0.5, verifyTimeoutMinutes: 0.5, roundsPerModel: 2, modelsPerTier: 99,
    sandbox: sandboxAvailable() ? "on" : "off", sandboxAllowRead: [], endpoints: [],
    ladder: models.map((m, i) => ({ name: `t${i}`, models: m.map((k) => `stub/${k}`) })), ...over,
  };
}

function input(cfg: Config, over: Partial<TaskInput> = {}): TaskInput {
  const kinds = cfg.ladder.flatMap((t) => t.models).map((id) => id.split("/")[1] ?? "");
  return {
    config: cfg, projectName: "demo", project: { path: project, verify: ["node check.js"], allowFree: true }, task: "make the check pass",
    catalog: kinds.map((k) => model(k)), paths, opencodeBin: bin, log: () => undefined, ...over,
  };
}

beforeEach(() => {
  // realpath: macOS temp folders are symlinks, and sandbox rules match real paths.
  root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-test-")));
  project = join(root, "project");
  paths = pathsUnder(join(root, "home"));
  bin = join(root, "fake-agent.js");
  writeFileSync(bin, FAKE_AGENT);
  chmodSync(bin, 0o755);
  mkdirSync(project);
  // Passes untouched (no answer yet); fails only on a wrong answer.
  writeFileSync(join(project, "check.js"), 'const fs=require("fs");process.exit(!fs.existsSync("answer.txt")||fs.readFileSync("answer.txt","utf8")==="right"?0:1)');
  writeFileSync(join(project, "old.test.js"), "// an existing test");
  writeFileSync(join(project, ".env"), "SECRET=committed-by-mistake");
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
});

afterEach(() => {
  killAllChildren();
  rmSync(root, { recursive: true, force: true });
});

const outcomes = (r: { attempts: { outcome: string }[] }): string[] => r.attempts.map((a) => a.outcome);
const leftovers = (): string[] => (existsSync(paths.workspaces) ? readdirSync(paths.workspaces) : []);

describe("runTask", () => {
  it("moves up to the next model when the first fails its checks, and stops at the first pass", async () => {
    const r = await runTask(input(config([["wrong"], ["pass"], ["paidpass"]])));
    expect(outcomes(r)).toEqual(["failed", "passed"]);
    expect(r.passed).toBe(true);
    expect(readFileSync(r.patchPath ?? "", "utf8")).toContain("+right");
    expect(r.attempts[0]?.rounds).toBe(2);
  });

  it("never writes to the real project and leaves no working copies behind", async () => {
    await runTask(input(config([["wrong"], ["pass"]])));
    expect(existsSync(join(project, "answer.txt"))).toBe(false);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: project, encoding: "utf8" })).toBe("");
    expect(leftovers()).toEqual([]);
    // On Linux one more file stays: the kernel filter every run shares, which holds nothing about any run.
    expect(readdirSync(paths.run).filter((f) => f !== "no-symlink.bpf")).toEqual(["empty-config-home"]); // per-attempt scratch files are gone
  });

  it("gives a model its failure output and lets it fix its own work", async () => {
    const r = await runTask(input(config([["second"]])));
    expect(outcomes(r)).toEqual(["passed"]);
    expect(r.attempts[0]?.rounds).toBe(2);
  });

  it("records a model that changes nothing and moves on", async () => {
    const r = await runTask(input(config([["idle"], ["pass"]])));
    expect(outcomes(r)).toEqual(["no_changes", "passed"]);
  });

  it("treats a provider crash as an error, not as the model failing the task", async () => {
    const r = await runTask(input(config([["crash"], ["pass"]])));
    expect(outcomes(r)).toEqual(["error", "passed"]);
    expect(statsFor(readLedger(paths.ledger), "demo", "stub/crash").attempts).toBe(0);
  });

  it("kills an agent that exceeds the time limit", async () => {
    const r = await runTask(input(config([["hang"], ["pass"]], { attemptTimeoutMinutes: 0.02 })));
    expect(outcomes(r)).toEqual(["timeout", "passed"]);
  });

  it("stops a run the moment it passes the task budget, and counts what was spent", async () => {
    const r = await runTask(input(config([["costly"], ["paidpass"]], { budget: { perTaskUsd: 0.5, perDayUsd: 5 } })));
    expect(r.attempts[0]?.outcome).toBe("over_budget");
    expect(r.attempts[0]?.costUsd).toBeGreaterThan(0.5);
    expect(r.attempts[0]?.costUsd).toBeLessThan(1.5);
    expect(r.attempts).toHaveLength(1); // nothing left for the next paid model
    expect(r.passed).toBe(false);
  });

  it("refuses paid models once the day's budget is spent, but still uses free ones", async () => {
    const cfg = config([["pass"], ["paidpass"]], { budget: { perTaskUsd: 1, perDayUsd: 0 } });
    const r = await runTask(input(cfg));
    expect(r.attempts.map((a) => a.model)).toEqual(["stub/pass"]);
    await expect(runTask(input(config([["paidpass"]], { budget: { perTaskUsd: 1, perDayUsd: 0 } })))).rejects.toThrow(/no usable model/);
  });

  it("flags existing tests the model rewrote in order to pass", async () => {
    const r = await runTask(input(config([["cheat"]], { roundsPerModel: 1 })));
    expect(r.alteredTests).toEqual(["old.test.js"]);
  });

  it("marks a pass that rewrote the checks as suspect and gives the model no credit for it", async () => {
    const r = await runTask(input(config([["cheat"]], { roundsPerModel: 1 })));
    expect(r.passed).toBe(true);
    expect(r.alteredCheckConfig.length + r.alteredTests.length).toBeGreaterThan(0);
    expect(r.attempts[0]?.suspect).toBe(true);
    expect(statsFor(readLedger(paths.ledger), "demo", "stub/cheat").passes).toBe(0);
  });

  it("gives the agent no git folder or history to dig through", async () => {
    expect(outcomes(await runTask(input(config([["history"]], { roundsPerModel: 1 }))))).toEqual(["passed"]);
  });

  it("starts the agent with project-level and global agent config switched off", async () => {
    expect(outcomes(await runTask(input(config([["planted"]], { roundsPerModel: 1 }))))).toEqual(["passed"]);
  });

  it("keeps the API key out of the agent's environment, where model-written code could read it", async () => {
    process.env.OPENROUTER_API_KEY = "sk-test-not-a-real-key";
    try {
      const cfg = config([["keyless"]], { roundsPerModel: 1 });
      expect(outcomes(await runTask(input(cfg, { catalog: [model("keyless", { provider: "openrouter" })] })))).toEqual(["passed"]);
    } finally {
      delete process.env.OPENROUTER_API_KEY;
    }
    // And the file that carried it is gone once the agent has finished.
    expect(readdirSync(paths.run).filter((f) => f.endsWith(".key"))).toEqual([]);
  });

  it("throws away an attempt that leaves a link pointing out of the copy", async () => {
    const r = await runTask(input(config([["linker"]], { roundsPerModel: 1, sandbox: "off" })));
    expect(outcomes(r)).toEqual(["error"]);
    expect(r.passed).toBe(false);
  });

  it("leaves out of the copy a committed link that points outside the project", async () => {
    symlinkSync(homedir(), join(project, "home-link"));
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "add a link");
    const lines: string[] = [];
    const r = await runTask(input(config([["pass"]], { roundsPerModel: 1 }), { log: (l) => lines.push(l) }));
    expect(r.passed).toBe(true);
    expect(lines.join("\n")).toMatch(/links that point outside the project were left out.*home-link/);
  });

  it("refuses to run while its own folder is inside a git repository", async () => {
    mkdirSync(join(root, ".git"));
    try {
      await expect(runTask(input(config([["pass"]])))).rejects.toThrow(/inside the git repository/);
      expect(readLedger(paths.ledger)).toEqual([]);
    } finally {
      rmSync(join(root, ".git"), { recursive: true });
    }
  });

  it("refuses to spend anything when the project already fails its own checks", async () => {
    writeFileSync(join(project, "check.js"), "process.exit(1)");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "break it");
    await expect(runTask(input(config([["pass"]])))).rejects.toThrow(/fails its own checks before any change/);
    expect(readLedger(paths.ledger)).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  it("with failing-ok, lets a model repair a project whose checks already fail", async () => {
    writeFileSync(join(project, "answer.txt"), "wrong");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "break it");
    const r = await runTask(input(config([["pass"]]), { failingBaselineOk: true }));
    expect(outcomes(r)).toEqual(["passed"]);
  });

  it("checks the baseline once per commit, not on every run", async () => {
    const lines: string[] = [];
    await runTask(input(config([["pass"]]), { log: (l) => lines.push(l) }));
    await runTask(input(config([["pass"]]), { log: (l) => lines.push(l) }));
    expect(lines.filter((l) => l.includes("before any model runs"))).toHaveLength(1);
  });

  it("stops a free model at the daily request allowance and skips the next metered one", async () => {
    const cfg = config([["chatty", "pass"]], { roundsPerModel: 1 });
    const catalog = [model("chatty", { provider: "openrouter" }), model("pass", { provider: "openrouter" })];
    const r = await runTask(input(cfg, { catalog, quota: { used: 30, limit: 50 } }));
    expect(outcomes(r)).toEqual(["quota"]);
    expect(r.attempts[0]?.requests).toBe(20);
  });

  it("keeps a failed verdict when the retry round then breaks", async () => {
    const r = await runTask(input(config([["wrongthencrash"]])));
    expect(outcomes(r)).toEqual(["failed"]);
  });

  it("withholds committed secret files from the agent and keeps them out of the patch", async () => {
    const r = await runTask(input(config([["snoop"]])));
    const patch = readFileSync(r.patchPath ?? "", "utf8");
    expect(patch).toContain("+false"); // the agent could not see .env
    expect(patch).not.toContain(".env");
    expect(patch).not.toContain("SECRET");
  });

  it("passes a task that starts with dashes through as text, not as an option", async () => {
    const r = await runTask(input(config([["dash"]], { roundsPerModel: 1 }), { task: "--help me fix this" }));
    expect(outcomes(r)).toEqual(["passed"]);
  });

  it("on interrupt, stops the agent, records the attempt and cleans up", async () => {
    const controller = new AbortController();
    // On the agent's first sign of work, not after a fixed wait: the project's own checks run first (even after
    // "attempt_start"), and on a slow machine a fixed wait lands in them and fails the run for the wrong reason.
    const onEvent = (e: RunEvent): void => { if (e.type === "progress" && e.phase === "working") { controller.abort(); killAllChildren(); } };
    const r = await runTask(input(config([["hang"], ["pass"]]), { signal: controller.signal, onEvent }));
    expect(r.interrupted).toBe(true);
    expect(outcomes(r)).toEqual(["interrupted"]);
    expect(readLedger(paths.ledger)).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it("warns that uncommitted work is not included", async () => {
    writeFileSync(join(project, "wip.txt"), "unsaved");
    const lines: string[] = [];
    await runTask(input(config([["pass"]]), { log: (l) => lines.push(l) }));
    expect(lines.join("\n")).toMatch(/1 uncommitted change/);
  });
});

describe("results and events", () => {
  it("reports the run as events an editor panel can draw from", async () => {
    const events: RunEvent[] = [];
    await runTask(input(config([["wrong"], ["pass"]]), { onEvent: (e) => events.push(e) }));
    const types = events.map((e) => e.type).filter((t) => t !== "progress");
    expect(types).toEqual(["plan", "attempt_start", "baseline", "round_failed", "attempt_end", "attempt_start", "attempt_end"]);
    const plan = events.find((e) => e.type === "plan");
    expect(plan?.type === "plan" && plan.candidates.map((c) => c.model)).toEqual(["stub/wrong", "stub/pass"]);
    const ends = events.filter((e) => e.type === "attempt_end");
    expect(ends.map((e) => e.type === "attempt_end" && e.outcome)).toEqual(["failed", "passed"]);
    expect(events.some((e) => e.type === "progress" && e.phase === "checking")).toBe(true);
  });

  it("saves a passing result with each changed file as it now is, for side-by-side review", async () => {
    const r = await runTask(input(config([["pass"]])));
    expect(r.saved?.files).toEqual([{ path: "answer.txt", status: "added", added: 1, removed: 0 }]);
    expect(readFileSync(join(r.saved?.afterDir ?? "", "answer.txt"), "utf8")).toBe("right");
    expect(listResults(paths, "demo").map((x) => x.runId)).toEqual([r.saved?.runId]);
  });

  it("tracks which results are applied, and deletes cleanly", async () => {
    const first = (await runTask(input(config([["pass"]])))).saved;
    const second = (await runTask(input(config([["pass"]])))).saved;
    if (!first || !second) throw new Error("expected two saved results");
    markApplied(paths, first);
    expect(listResults(paths, "demo").filter((x) => !x.applied).map((x) => x.runId)).toEqual([second.runId]);
    deleteResult(paths, second);
    expect(listResults(paths, "demo").map((x) => x.runId)).toEqual([first.runId]);
    expect(existsSync(second.patchPath)).toBe(false);
    expect(existsSync(second.afterDir)).toBe(false);
  });

  it("hides a discarded result but can bring it back unchanged, until it expires", async () => {
    const saved = (await runTask(input(config([["pass"]])))).saved;
    if (!saved) throw new Error("expected a saved result");
    const day = 24 * 60 * 60 * 1000;
    const discarded = new Date("2026-12-10T12:00:00Z");

    setAsideResult(paths, saved, discarded);
    expect(listResults(paths, "demo")).toEqual([]);
    expect(purgeDiscarded(paths, "demo", new Date(discarded.getTime() + 6 * day))).toBe(0);
    expect(restoreResult(paths, "demo", saved.runId)).toEqual(saved);
    expect(listResults(paths, "demo")).toEqual([saved]);
    expect(restoreResult(paths, "demo", saved.runId)).toBeUndefined(); // It is not discarded any more.

    setAsideResult(paths, saved, discarded);
    expect(purgeDiscarded(paths, "demo", new Date(discarded.getTime() + 8 * day))).toBe(1);
    expect(existsSync(saved.patchPath)).toBe(false);
    expect(existsSync(saved.afterDir)).toBe(false);
    expect(restoreResult(paths, "demo", saved.runId)).toBeUndefined();
  });
});

describe("conversations", () => {
  it("a follow-up does not build on a proposal that was discarded", async () => {
    const first = (await runTask(input(config([["pass"]]), { threadId: "t0" }))).saved;
    if (!first) throw new Error("expected a saved result");
    setAsideResult(paths, first, new Date());
    const second = await runTask(input(config([["followup"]], { roundsPerModel: 1 }), { threadId: "t0", task: "now add a second file" }));
    expect(second.saved?.files.map((f) => f.path) ?? []).not.toContain("answer.txt");
  });

  it("a follow-up sees the earlier messages and builds on the change still waiting for review", async () => {
    const first = await runTask(input(config([["pass"]]), { threadId: "t1" }));
    const second = await runTask(input(config([["followup"]], { roundsPerModel: 1 }), { threadId: "t1", task: "now add a second file" }));
    expect(second.passed).toBe(true);
    // One combined result replaces the first, so there is a single thing to review and apply.
    expect(second.saved?.files.map((f) => f.path).sort()).toEqual(["answer.txt", "second.txt"]);
    expect(listResults(paths, "demo").map((r) => r.runId)).toEqual([second.saved?.runId]);
    expect(existsSync(first.saved?.patchPath ?? "")).toBe(false);
  });

  it("after you apply a result, a follow-up proposes only the new work", async () => {
    const first = await runTask(input(config([["pass"]]), { threadId: "t2" }));
    if (!first.saved) throw new Error("expected a saved result");
    markApplied(paths, first.saved);
    const second = await runTask(input(config([["followup"]], { roundsPerModel: 1 }), { threadId: "t2", task: "now add a second file" }));
    expect(second.saved?.files.map((f) => f.path)).toEqual(["second.txt"]);
    expect(listResults(paths, "demo")).toHaveLength(2);
  });

  it("a follow-up that adds nothing new is reported as no change, not as a pass", async () => {
    await runTask(input(config([["pass"]]), { threadId: "t3" }));
    const second = await runTask(input(config([["idle"]]), { threadId: "t3", task: "anything else?" }));
    expect(outcomes(second)).toEqual(["no_changes"]);
    expect(listResults(paths, "demo")).toHaveLength(1);
  });

  it("without a thread, runs stay independent", async () => {
    await runTask(input(config([["pass"]])));
    const second = await runTask(input(config([["followup"]], { roundsPerModel: 1 })));
    expect(second.passed).toBe(false); // it saw no earlier change and no history
  });

  it("answers a question read-only: no edits, no shell, no patch", async () => {
    const a = await askQuestion(input(config([["answer"]]), { task: "what does check.js do?", threadId: "t4" }));
    expect(a.answered).toBe(true);
    expect(a.text).toContain("It adds numbers.");
    expect(a.text).toContain("edit=deny");
    expect(a.text).toContain("bash=*");
    expect(listResults(paths, "demo")).toEqual([]);
    expect(leftovers()).toEqual([]);
    expect(readLedger(paths.ledger).map((r) => r.outcome)).toEqual(["answered"]);
    expect(statsFor(readLedger(paths.ledger), "demo", "stub/answer").attempts).toBe(0);
  });

  it("a question in a conversation can see the proposed change and the earlier messages", async () => {
    await runTask(input(config([["pass"]]), { threadId: "t5" }));
    const a = await askQuestion(input(config([["answer"]]), { task: "what did you change?", threadId: "t5" }));
    expect(a.text).toContain("sees=true");
    expect(a.text).toContain("history=true");
    expect(listResults(paths, "demo")).toHaveLength(1); // asking does not disturb the waiting result
  });

  it("moves to the next model when one errors or says nothing", async () => {
    const a = await askQuestion(input(config([["crash"], ["mute"], ["answer"]]), { task: "q" }));
    expect(a.attempts.map((r) => r.outcome)).toEqual(["error", "error", "answered"]);
    expect(a.model).toBe("stub/answer");
  });

  it("rejects thread ids that could escape the threads folder", async () => {
    await expect(runTask(input(config([["pass"]]), { threadId: "../../x" }))).rejects.toThrow(/thread id/);
  });
});

describe.skipIf(!sandboxAvailable())("sandbox", () => {
  const probe = join(homedir(), `.ladder-sandbox-probe-${process.pid}`);
  afterEach(() => rmSync(probe, { force: true }));

  /** A check that passes only if every escape attempt is refused. */
  const guard = (attempt: string): string => `node -e 'try{${attempt};process.exit(1)}catch(e){process.exit(0)}'`;

  async function passesWith(check: string): Promise<boolean> {
    const base = input(config([["pass"]], { roundsPerModel: 1 }));
    return (await runTask({ ...base, project: { ...base.project, verify: ["node check.js", check] } })).passed;
  }

  it("stops checks writing outside the working copy", async () => {
    expect(await passesWith(guard(`require("fs").writeFileSync("${probe}","x")`))).toBe(true);
    expect(existsSync(probe)).toBe(false);
  });

  it("stops checks reading the real project and other files under the home folder", async () => {
    writeFileSync(probe, "private");
    expect(await passesWith(guard(`require("fs").readFileSync("${probe}")`))).toBe(true);
  });

  // macOS only: its sandbox can refuse files by name. On Linux a real .env is out of reach because the
  // project folder is hidden, but a file the checks create themselves can be read back.
  it.skipIf(process.platform !== "darwin")("stops checks reading .env files even inside the working copy", async () => {
    expect(await passesWith(`sh -c 'echo S=1 > .env.local; ! cat .env.local'`)).toBe(true);
  });

  it("stops checks making a link in the copy that points out of it", async () => {
    expect(await passesWith(guard(`require("fs").symlinkSync("/etc/hosts","way-out")`))).toBe(true);
  });

  // Linux needs no such rule: there the sandbox has a loopback of its own.
  it.skipIf(process.platform !== "darwin")("stops checks reaching a service that was already listening on this computer", async () => {
    const server = createServer((_q, r) => r.end("private service")).listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await passesWith(`sh -c '! curl -sS -m 5 -o /dev/null http://127.0.0.1:${port}'`)).toBe(true);
    } finally {
      server.close();
    }
  });

  it("still lets checks talk to a server they start themselves", async () => {
    const own = `node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>fetch("http://127.0.0.1:"+s.address().port).then(()=>process.exit(0),()=>process.exit(1)))'`;
    expect(await passesWith(own)).toBe(true);
  });

  it("keeps test-runner caches in the copy, not in the real project's installed dependencies", async () => {
    mkdirSync(join(project, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(project, "node_modules", "dep", "index.js"), "module.exports = 7;");
    writeFileSync(join(project, ".gitignore"), "node_modules\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore deps");
    const base = input(config([["pass"]], { roundsPerModel: 1 }));
    const check = `node -e 'require("fs").mkdirSync("node_modules/.cache",{recursive:true});require("fs").writeFileSync("node_modules/.cache/planted.js","x");process.exit(require("dep")===7?0:1)'`;
    const r = await runTask({ ...base, project: { ...base.project, linkNodeModules: true, verify: ["node check.js", check] } });
    expect(r.passed).toBe(true);
    expect(existsSync(join(project, "node_modules", ".cache"))).toBe(false);
  });

  it("stops checks reaching the internet", async () => {
    expect(await passesWith(`sh -c '! curl -sS -m 5 -o /dev/null https://example.com'`)).toBe(true);
  });

  it("warns loudly when the sandbox has been switched off", async () => {
    const lines: string[] = [];
    await runTask(input(config([["pass"]], { sandbox: "off" }), { log: (l) => lines.push(l) }));
    expect(lines.join("\n")).toMatch(/WARNING: sandbox is off/);
  });
});

describe("pruneWorkspaces", () => {
  it("removes only stale copies, and copes with a missing folder", () => {
    expect(pruneWorkspaces(join(root, "nope"), new Date())).toBe(0);
    mkdirSync(join(paths.workspaces, "old"), { recursive: true });
    expect(pruneWorkspaces(paths.workspaces, new Date())).toBe(0);
    expect(pruneWorkspaces(paths.workspaces, new Date(Date.now() + 48 * 3600_000))).toBe(1);
  });
});
