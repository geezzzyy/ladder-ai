import { describe, expect, it } from "vitest";
import { isFinal, modelLabel, orphanResults, parseEvent, phaseFor, reconcile, reduce, settleRun, splitLines, startRun, without, type RunEvent, type RunView, type SavedResult, type Status } from "./state";

const plan: RunEvent = { type: "plan", budgetUsd: 0.75, candidates: [
  { model: "opencode/deepseek-v4.1-flash-free", tier: "free", free: true, estCostUsd: 0 },
  { model: "openrouter/qwen/qwen3.8-27b", tier: "mid", free: false, estCostUsd: 0.07 },
] };
const play = (events: RunEvent[]): RunView => events.reduce(reduce, startRun("do it"));
const saved: SavedResult = { runId: "r1", project: "p", projectPath: "/p", task: "do it", model: "m", costUsd: 0.02, seconds: 9, at: "2026-12-10T00:00:00Z", files: [], alteredTests: [], alteredCheckConfig: [], patchPath: "/x.patch", afterDir: "/x/after", applied: false };

describe("modelLabel", () => {
  it("turns model ids into names people recognise", () => {
    expect(modelLabel("opencode/deepseek-v4.1-flash-free")).toBe("DeepSeek V4.1 Flash");
    expect(modelLabel("openrouter/nvidia/nemotron-3-ultra-550b-a55b:free")).toBe("Nemotron 3 Ultra");
    expect(modelLabel("openrouter/deepseek/deepseek-v4.1-flash-1017")).toBe("DeepSeek V4.1 Flash");
    expect(modelLabel("openrouter/qwen/qwen3.8-27b")).toBe("Qwen 3.8");
    expect(modelLabel("openrouter/moonshotai/kimi-k3.1-pro")).toBe("Kimi K3.1 Pro");
    expect(modelLabel("openrouter/meta/muse-ember-1.1:free")).toBe("Muse Ember 1.1");
  });
});

describe("reduce", () => {
  it("lays out one rung per planned model", () => {
    const run = play([plan]);
    expect(run.status).toBe("running");
    expect(run.rungs.map((r) => [r.label, r.state, r.free])).toEqual([["DeepSeek V4.1 Flash", "waiting", true], ["Qwen 3.8", "waiting", false]]);
  });

  it("follows a model that fails, retries, fails again, then the next one passing", () => {
    const run = play([
      plan,
      { type: "attempt_start", index: 0, model: "a" },
      { type: "baseline", commit: "abc" },
      { type: "progress", index: 0, model: "a", round: 1, phase: "working", requests: 3, costUsd: 0 },
      { type: "progress", index: 0, model: "a", round: 1, phase: "checking", requests: 5, costUsd: 0 },
      { type: "round_failed", index: 0, model: "a", round: 1, detail: "`npm test` failed" },
      { type: "progress", index: 0, model: "a", round: 2, phase: "working", requests: 8, costUsd: 0 },
      { type: "attempt_end", index: 0, model: "a", outcome: "failed", seconds: 60, requests: 9, costUsd: 0, detail: "" },
      { type: "attempt_start", index: 1, model: "b" },
      { type: "progress", index: 1, model: "b", round: 1, phase: "working", requests: 2, costUsd: 0.01 },
      { type: "attempt_end", index: 1, model: "b", outcome: "passed", seconds: 30, requests: 4, costUsd: 0.02, detail: "" },
      { type: "result", passed: true, interrupted: false, spentUsd: 0.02, saved },
    ]);
    expect(run.rungs.map((r) => r.state)).toEqual(["failed", "passed"]);
    expect(run.rungs[0]?.detail).toMatch(/did not pass/);
    expect(run.status).toBe("passed");
    expect(run.spentUsd).toBe(0.02);
    expect(run.result?.runId).toBe("r1");
    expect(run.checkingBaseline).toBe(false);
  });

  it("shows the baseline check while it runs and clears it when work starts", () => {
    const checking = play([plan, { type: "attempt_start", index: 0, model: "a" }, { type: "baseline", commit: "abc" }]);
    expect(checking.checkingBaseline).toBe(true);
    expect(reduce(checking, { type: "progress", index: 0, model: "a", round: 1, phase: "working", requests: 1, costUsd: 0 }).checkingBaseline).toBe(false);
  });

  it("marks the retry round distinctly", () => {
    const run = play([plan, { type: "attempt_start", index: 0, model: "a" }, { type: "progress", index: 0, model: "a", round: 2, phase: "working", requests: 6, costUsd: 0 }]);
    expect(run.rungs[0]?.state).toBe("retrying");
  });

  it("closes off a model that was still working when the run was stopped", () => {
    const run = play([plan, { type: "attempt_start", index: 0, model: "a" }, { type: "result", passed: false, interrupted: true, spentUsd: 0, saved: null }]);
    expect(run.status).toBe("stopped");
    expect(run.rungs[0]?.state).toBe("failed");
    expect(run.rungs[1]?.state).toBe("waiting");
  });

  it("explains provider errors and skipped models in plain words", () => {
    const run = play([
      plan,
      { type: "attempt_start", index: 0, model: "a" },
      { type: "attempt_end", index: 0, model: "a", outcome: "error", seconds: 2, requests: 0, costUsd: 0, detail: "429" },
      { type: "skip", model: "openrouter/qwen/qwen3.8-27b", reason: "not enough budget left" },
      { type: "result", passed: false, interrupted: false, spentUsd: 0, saved: null },
    ]);
    expect(run.rungs[0]).toMatchObject({ state: "error", detail: "The provider returned an error." });
    expect(run.rungs[1]).toMatchObject({ state: "skipped", detail: "Skipped: not enough budget left." });
    expect(run.status).toBe("failed");
  });

  it("keeps notes and surfaces a failure that stops the run", () => {
    const run = play([{ type: "note", text: "note: 2 uncommitted change(s) are NOT included" }, { type: "error", message: "the project fails its own checks", baseline: true }]);
    expect(run.notes).toEqual(["2 uncommitted change(s) are NOT included"]);
    expect(run.status).toBe("error");
    expect(run.error).toMatch(/tick "Checks already failing"/);
    expect(reduce(startRun("x"), { type: "error", message: "unknown project" }).error).toBe("unknown project");
  });
});

describe("conversation", () => {
  it("shows a question's answer and who gave it", () => {
    const run = [plan, { type: "attempt_start", index: 0, model: "a" } as RunEvent, { type: "attempt_end", index: 0, model: "a", outcome: "answered", seconds: 5, requests: 2, costUsd: 0, detail: "" } as RunEvent,
      { type: "answer", answered: true, interrupted: false, text: "It adds numbers.", model: "opencode/deepseek-v4.1-flash-free", spentUsd: 0 } as RunEvent].reduce(reduce, startRun("what does it do?", "ask", "1"));
    expect(run).toMatchObject({ mode: "ask", status: "answered", answer: "It adds numbers." });
    expect(run.rungs[0]?.state).toBe("passed");
  });

  it("marks an earlier proposal as folded into a newer one, or discarded", () => {
    const turn = (id: string, runId: string | null): RunView => ({ ...startRun("t", "change", id), status: "passed", result: runId ? { ...saved, runId } : null });
    const folded = reconcile([turn("1", "a"), turn("2", "b")], ["b"]);
    expect(folded.map((t) => t.resultState)).toEqual(["superseded", "pending"]);
    expect(reconcile([turn("1", "a")], []).map((t) => t.resultState)).toEqual(["discarded"]);
    // A result that arrived after the list was asked for is not judged by it.
    expect(reconcile([turn("1", "a")], [], new Set<string>()).map((t) => t.resultState)).toEqual(["pending"]);
    // One written off wrongly comes back when the list shows it waiting.
    expect(reconcile([{ ...turn("1", "a"), resultState: "discarded" as const }], ["a"]).map((t) => t.resultState)).toEqual(["pending"]);
    const applied = { ...turn("1", "a"), resultState: "applied" as const };
    expect(reconcile([applied], [])[0]?.resultState).toBe("applied");
  });

  it("lists waiting results that are not part of the conversation on screen", () => {
    const turns = [{ ...startRun("t", "change", "1"), result: { ...saved, runId: "a" } }];
    expect(orphanResults(turns, [{ ...saved, runId: "a" }, { ...saved, runId: "z" }]).map((r) => r.runId)).toEqual(["z"]);
  });
});

describe("a change that was kept at once", () => {
  it("is shown as applied, not as waiting", () => {
    const run = reduce(startRun("x"), { type: "result", passed: true, interrupted: false, spentUsd: 0, saved: { ...saved, applied: true } });
    expect(run.resultState).toBe("applied");
    expect(reduce(startRun("x"), { type: "result", passed: true, interrupted: false, spentUsd: 0, saved }).resultState).toBe("pending");
  });
});

describe("settleRun", () => {
  const working = play([plan, { type: "attempt_start", index: 0, model: "a" }]);
  it("marks a run stopped before it could report as stopped, not as an error", () => {
    expect(settleRun(startRun("x"), true).status).toBe("stopped");
    const killed = settleRun(reduce(working, { type: "error", message: "The run ended unexpectedly." }), true);
    expect(killed).toMatchObject({ status: "stopped", error: "" });
    expect(killed.rungs[0]?.state).toBe("failed");
  });
  it("never leaves a dead run looking busy", () => {
    expect(settleRun(working, false)).toMatchObject({ status: "error", error: "The run ended unexpectedly." });
  });
  it("leaves a run that reported its own ending alone, even if Stop came too late", () => {
    const passed = reduce(working, { type: "result", passed: true, interrupted: false, spentUsd: 0, saved });
    expect(settleRun(passed, true)).toBe(passed);
    expect(settleRun(passed, false)).toBe(passed);
  });
});

describe("without", () => {
  it("drops one key and leaves the original alone", () => {
    const before = { a: 1, b: 2 };
    expect(without(before, "a")).toEqual({ b: 2 });
    expect(before).toEqual({ a: 1, b: 2 });
  });
});

describe("phaseFor", () => {
  const status = (over: Partial<Status>): Status => ({ project: null, isGitRepo: true, keySet: true, sandbox: "on", spentTodayUsd: 0, dayBudgetUsd: 3, tiers: ["free"], freeQuota: null, pending: [], ...over });
  it("picks the screen from what is known", () => {
    expect(phaseFor(false, true, null)).toBe("no-folder");
    expect(phaseFor(true, false, null)).toBe("no-cli");
    expect(phaseFor(true, true, null)).toBe("loading");
    expect(phaseFor(true, true, status({ isGitRepo: false }))).toBe("not-git");
    expect(phaseFor(true, true, status({}))).toBe("unregistered");
    expect(phaseFor(true, true, status({ project: { name: "p", path: "/p", allowFree: false, verify: ["t"] } }))).toBe("ready");
  });
});

describe("reading CLI output", () => {
  it("handles events split across chunks", () => {
    const a = splitLines("", '{"type":"note","te');
    expect(a.lines).toEqual([]);
    const b = splitLines(a.rest, 'xt":"hi"}\n{"type":"baseline","commit":"c"}\n');
    expect(b.lines.map(parseEvent)).toEqual([{ type: "note", text: "hi" }, { type: "baseline", commit: "c" }]);
    expect(b.rest).toBe("");
  });
  it("recognises every way a run can end, so a finished run is never reported as a crash", () => {
    expect(isFinal({ type: "result", passed: true, interrupted: false, spentUsd: 0, saved: null })).toBe(true);
    expect(isFinal({ type: "answer", answered: true, interrupted: false, text: "x", model: "m", spentUsd: 0 })).toBe(true);
    expect(isFinal({ type: "error", message: "x" })).toBe(true);
    expect(isFinal({ type: "note", text: "x" })).toBe(false);
  });
  it("ignores lines that are not events", () => {
    expect(parseEvent("warning: something")).toBeNull();
    expect(parseEvent("42")).toBeNull();
  });
});

describe("plan mode and setup", () => {
  it("shows a plan as an answer, not as a change", () => {
    const run = reduce(startRun("add rate limiting", "plan"), { type: "answer", answered: true, interrupted: false, text: "1. Edit api.ts", model: "m", spentUsd: 0 });
    expect(run).toMatchObject({ mode: "plan", status: "answered", answer: "1. Edit api.ts", result: null });
  });

  it("asks for OpenCode before anything else when it is missing", () => {
    const base: Status = { project: null, isGitRepo: false, keySet: false, sandbox: "on", spentTodayUsd: 0, dayBudgetUsd: 3, tiers: [], freeQuota: null, pending: [] };
    expect(phaseFor(true, true, { ...base, opencodeInstalled: false })).toBe("no-opencode");
    expect(phaseFor(true, true, { ...base, opencodeInstalled: true })).toBe("not-git");
    // An older engine does not report it; that must not block the panel.
    expect(phaseFor(true, true, base)).toBe("not-git");
  });
});

describe("systems without a sandbox", () => {
  it("explains the sandbox problem before asking for anything else", () => {
    const base: Status = { project: null, isGitRepo: true, keySet: false, sandbox: "on", spentTodayUsd: 0, dayBudgetUsd: 3, tiers: [], freeQuota: null, pending: [] };
    expect(phaseFor(true, true, { ...base, sandboxProblem: "Use WSL.", opencodeInstalled: false })).toBe("no-sandbox");
    expect(phaseFor(true, true, { ...base, sandboxProblem: null })).toBe("unregistered");
  });
});
