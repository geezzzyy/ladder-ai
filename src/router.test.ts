import { describe, expect, it } from "vitest";
import { plan, type PlanInput } from "./router.js";
import type { ModelInfo, ModelStats } from "./types.js";

const m = (id: string, over: Partial<ModelInfo> = {}): ModelInfo => ({
  id, provider: id.startsWith("opencode/") ? "opencode" : "openrouter", free: false,
  inputUsdPerM: 0.1, outputUsdPerM: 0.5, context: 1_000_000, tools: true, usable: true, ...over,
});
const none: ModelStats = { attempts: 0, passes: 0, avgCostUsd: 0 };

function input(over: Partial<PlanInput> = {}): PlanInput {
  return {
    ladder: [
      { name: "free", models: ["opencode/a-free", "openrouter/b:free"] },
      { name: "cheap", models: ["openrouter/c"] },
      { name: "strong", models: ["openrouter/d"] },
    ],
    catalog: [m("opencode/a-free", { free: true }), m("openrouter/b:free", { free: true }), m("openrouter/c"), m("openrouter/d", { inputUsdPerM: 2, outputUsdPerM: 10 })],
    allowFree: true, stats: () => none, freeRequestsToday: 0, freeDailyCap: 1000, budgetUsd: 5, ...over,
  };
}
const ids = (i: PlanInput): string[] => plan(i).candidates.map((c) => c.model.id);

describe("plan", () => {
  it("orders tiers cheapest first", () => {
    expect(ids(input())).toEqual(["opencode/a-free", "openrouter/b:free", "openrouter/c", "openrouter/d"]);
  });

  it("never sends a project that disallows free models to a free endpoint", () => {
    expect(ids(input({ allowFree: false }))).toEqual(["openrouter/c", "openrouter/d"]);
  });

  it("skips OpenRouter free models near the daily cap but keeps other free providers", () => {
    expect(ids(input({ freeRequestsToday: 950 }))).toEqual(["opencode/a-free", "openrouter/c", "openrouter/d"]);
  });

  it("still uses free models under a small daily cap", () => {
    expect(ids(input({ freeDailyCap: 50 }))).toContain("openrouter/b:free");
    expect(ids(input({ freeDailyCap: 50, freeRequestsToday: 45 }))).not.toContain("openrouter/b:free");
  });

  it("skips models whose estimated cost exceeds the remaining budget", () => {
    const r = plan(input({ budgetUsd: 0.5 }));
    expect(r.candidates.map((c) => c.model.id)).not.toContain("openrouter/d");
    expect(r.skipped.find((s) => s.model === "openrouter/d")?.reason).toMatch(/budget/);
  });

  it("with no budget left, still offers free models", () => {
    expect(ids(input({ budgetUsd: 0 }))).toEqual(["opencode/a-free", "openrouter/b:free"]);
  });

  it("prefers the model with the better record inside a tier", () => {
    const stats = (id: string): ModelStats => (id === "openrouter/b:free" ? { attempts: 4, passes: 4, avgCostUsd: 0 } : none);
    expect(ids(input({ stats })).slice(0, 2)).toEqual(["openrouter/b:free", "opencode/a-free"]);
  });

  it("benches a model that keeps failing, but not on thin evidence", () => {
    const bad = (attempts: number) => (id: string): ModelStats => (id === "opencode/a-free" ? { attempts, passes: 0, avgCostUsd: 0 } : none);
    expect(ids(input({ stats: bad(5) }))).not.toContain("opencode/a-free");
    expect(ids(input({ stats: bad(4) }))).toContain("opencode/a-free");
  });

  it("skips models that vanished, are unusable, or lack tool support", () => {
    const catalog = [m("openrouter/b:free", { free: true, usable: false, unusableReason: "no key" }), m("openrouter/c", { tools: false }), m("openrouter/d")];
    const r = plan(input({ catalog }));
    expect(r.candidates.map((c) => c.model.id)).toEqual(["openrouter/d"]);
    expect(r.skipped).toHaveLength(3);
  });

  it("can start from a higher tier and rejects unknown tiers", () => {
    expect(ids(input({ startTier: "cheap" }))).toEqual(["openrouter/c", "openrouter/d"]);
    expect(() => plan(input({ startTier: "nope" }))).toThrow(/unknown tier/);
  });

  it("uses real average cost once a model has history", () => {
    const stats = (id: string): ModelStats => (id === "openrouter/c" ? { attempts: 3, passes: 2, avgCostUsd: 1.5 } : none);
    expect(ids(input({ stats, budgetUsd: 1 }))).not.toContain("openrouter/c");
  });
});
