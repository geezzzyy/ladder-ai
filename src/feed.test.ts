import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { advance, Feeds, newTurn, type FeedTurn, type Mode } from "./feed.js";
import { blanksIn } from "./pagecheck.js";

const at = new Date("2026-12-10T10:00:00Z");
const later = new Date("2026-12-10T10:01:30Z");
const play = (mode: Mode, events: Record<string, unknown>[], result?: Record<string, unknown>): FeedTurn => {
  const t = newTurn("1", mode, false, "do it", at);
  for (const e of events) advance(t, e, later, e.type === "result" ? result : undefined);
  return t;
};

describe("a turn of the conversation", () => {
  it("says what is happening in words, not model names", () => {
    const t = newTurn("1", "run", false, "x", at);
    const stages = [{ type: "baseline" }, { type: "attempt_start" }, { type: "progress", phase: "checking", round: 1 }, { type: "round_failed" }, { type: "attempt_end", model: "a/b", outcome: "failed", seconds: 9, costUsd: 0 }, { type: "attempt_start" }]
      .map((e) => { advance(t, e, later); return t.stage; });
    expect(stages).toEqual(["Checking your project first", "Building it", "Checking that it works", "Found a problem. Fixing it", "Found a problem. Fixing it", "That one got stuck or failed. Trying another model"]);
    expect(t.tries).toEqual([{ model: "a/b", outcome: "failed", seconds: 9, costUsd: 0 }]);
  });

  it("ends with the model's own account of a change, and how long it took", () => {
    const t = play("run", [{ type: "attempt_start" }, { type: "result", passed: true, spentUsd: 0.02 }], { runId: "r1", summary: "I made your menu page." });
    expect(t).toMatchObject({ status: "done", stage: "", text: "I made your menu page.", spentUsd: 0.02, seconds: 90, result: { runId: "r1" } });
  });

  it("says plainly when nothing came of it", () => {
    expect(play("run", [{ type: "result", passed: false }]).text).toMatch(/not changed/);
    expect(play("run", [{ type: "result", passed: false, interrupted: true }]).status).toBe("stopped");
    expect(play("ask", [{ type: "answer", answered: true, text: "It adds." }])).toMatchObject({ status: "done", text: "It adds." });
    expect(play("ask", [{ type: "answer", answered: false }]).status).toBe("failed");
    expect(play("picture", [{ type: "pictures", made: true, id: "p1", count: 3 }]).pictures).toEqual({ id: "p1", count: 3, used: {} });
    expect(play("picture", [{ type: "pictures", made: false }]).status).toBe("failed");
    expect(play("run", [{ type: "error", message: "no model" }])).toMatchObject({ status: "error", text: "no model" });
    expect(play("run", [{ type: "error", baseline: true, message: "x --failing-ok" }]).text).not.toContain("--failing-ok");
  });

  it("does not grow without limit, however much a run says", () => {
    const t = newTurn("1", "ask", false, "x", at);
    for (let i = 0; i < 500; i++) { advance(t, { type: "note", text: "n".repeat(5000) }, later); advance(t, { type: "attempt_end", model: "m" }, later); }
    advance(t, { type: "answer", answered: true, text: "a".repeat(1_000_000) }, later);
    expect(JSON.stringify(t).length).toBeLessThan(30_000);
  });
});

describe("keeping conversations", () => {
  it("reads back what it wrote, and closes off a turn cut short by a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-feed-"));
    try {
      const a = new Feeds(dir);
      a.add("shop", play("ask", [{ type: "answer", answered: true, text: "yes" }]));
      a.add("shop", newTurn("2", "run", false, "unfinished", at));
      const turns = new Feeds(dir).turns("shop");
      expect(turns.map((t) => t.status)).toEqual(["done", "stopped"]);
      expect(new Feeds(dir).turns("other")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps only the latest turns", () => {
    const f = new Feeds();
    for (let i = 0; i < 230; i++) f.add("p", newTurn(String(i), "ask", false, "x", at));
    expect(f.turns("p")).toHaveLength(200);
    expect(f.turns("p")[0]?.id).toBe("30");
  });
});

describe("blanks", () => {
  it("finds the details a page still waits for", () => {
    expect(blanksIn('<a href="tel:[your phone number]">[Your Phone Number]</a> [your studio address] items[i] [yours] [your <b>x</b>]')).toEqual(["phone number", "studio address"]);
  });
});
