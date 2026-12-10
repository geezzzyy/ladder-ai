import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildOpencodeConfig, parseEvent, priceTokens } from "./agent.js";
import { parseOpencodeList, parseOpenRouter } from "./catalog.js";
import { parseConfig, parseProjects } from "./config.js";
import { freeOpenRouterRequestsToday, readLedger, spentToday, statsFor } from "./ledger.js";
import type { AttemptRecord, ModelInfo } from "./types.js";
import { buildBwrapArgs, buildProfile, noSymlinkFilter } from "./sandbox.js";
import { enclosingRepo, isCheckConfig, isSecretFile, isTestFile, outsideLinks, parseNameStatus, parseNumstat } from "./workspace.js";

const paid: ModelInfo = { id: "openrouter/x/y", provider: "openrouter", free: false, inputUsdPerM: 1, outputUsdPerM: 4, context: 1, tools: true, usable: true };

describe("opencode events", () => {
  it("reads tokens and cost from a real step_finish line", () => {
    const line = '{"type":"step_finish","part":{"type":"step-finish","tokens":{"total":13241,"input":262,"output":162,"reasoning":17,"cache":{"write":0,"read":12800}},"cost":0.002,"reason":"tool-calls"}}';
    expect(parseEvent(line).step).toEqual({ tokens: { input: 262, output: 162, reasoning: 17, cacheRead: 12800, cacheWrite: 0 }, cost: 0.002 });
  });
  it("ignores non-JSON and unknown events", () => {
    expect(parseEvent("not json")).toEqual({});
    expect(parseEvent('{"type":"tool_use","part":{}}')).toEqual({});
  });
  it("prices tokens conservatively and free models at zero", () => {
    const t = { input: 500_000, output: 100_000, reasoning: 0, cacheRead: 500_000, cacheWrite: 0 };
    expect(priceTokens(paid, t)).toBeCloseTo(1.4);
    expect(priceTokens({ ...paid, free: true }, t)).toBe(0);
  });
});

describe("agent permissions", () => {
  const cfg = buildOpencodeConfig(["npm run check"], paid) as { permission: Record<string, unknown>; provider: unknown };
  it("denies network, outside files and arbitrary shell", () => {
    expect(cfg.permission.webfetch).toBe("deny");
    expect(cfg.permission.external_directory).toBe("deny");
    expect((cfg.permission.bash as Record<string, string>)["*"]).toBe("deny");
  });
  it("allows only the checks, exactly or with arguments: no npx, no git, no prefix tricks", () => {
    expect(Object.keys(cfg.permission.bash as Record<string, string>).sort()).toEqual(["*", "npm run check", "npm run check *"]);
  });
  it("forbids editing OpenCode's own config and dependencies at any depth", () => {
    const edit = cfg.permission.edit as Record<string, string>;
    for (const k of ["opencode.json", ".opencode/**", "**/node_modules/**"]) expect(edit[k]).toBe("deny");
  });
  it("routes the agent's shell through the sandbox when given one", () => {
    expect((buildOpencodeConfig(["t"], paid, "/x/shell.sh") as { shell?: string }).shell).toBe("/x/shell.sh");
    expect("shell" in cfg).toBe(false);
  });
  it("allows the project's own check commands and declares the model", () => {
    expect(cfg.provider).toEqual({ openrouter: { models: { "x/y": {} } } });
  });
});

describe("catalog", () => {
  const payload = { data: [
    { id: "a/free-one:free", context_length: 1000, pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] },
    { id: "b/paid", context_length: 2000, pricing: { prompt: "0.0000003", completion: "0.0000012" } },
    { broken: true },
  ] };
  it("converts prices to USD per million and flags free and tool support", () => {
    const [free, p] = parseOpenRouter(payload, true);
    expect(free).toMatchObject({ id: "openrouter/a/free-one:free", free: true, tools: true, usable: true });
    expect(p?.inputUsdPerM).toBeCloseTo(0.3);
    expect(p?.outputUsdPerM).toBeCloseTo(1.2);
    expect(p?.tools).toBe(false);
  });
  it("refuses models whose price is not a fixed non-negative number", () => {
    const odd = { data: [
      { id: "x/varies", context_length: 1, pricing: { prompt: "-1", completion: "-1" }, supported_parameters: ["tools"] },
      { id: "x/garbage", context_length: 1, pricing: { prompt: "n/a", completion: "0" }, supported_parameters: ["tools"] },
    ] };
    for (const m of parseOpenRouter(odd, true)) {
      expect(m).toMatchObject({ usable: false, free: false, inputUsdPerM: Infinity });
    }
  });
  it("marks OpenRouter models unusable without a key", () => {
    expect(parseOpenRouter(payload, false).every((x) => !x.usable)).toBe(true);
  });
  it("treats unpriced OpenCode models as unaffordable", () => {
    const [free, other] = parseOpencodeList("opencode/a-free\nopencode/big\njunk\n");
    expect(free?.free).toBe(true);
    expect(other?.inputUsdPerM).toBe(Infinity);
  });
});

describe("ledger", () => {
  const rec = (over: Partial<AttemptRecord>): AttemptRecord => ({
    ts: "2026-12-10T10:00:00.000Z", runId: "r", project: "p", task: "t", model: "openrouter/a:free", tier: "free", free: true, outcome: "passed",
    costUsd: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, requests: 10, seconds: 1, rounds: 1, ...over,
  });
  const now = new Date("2026-12-10T23:00:00Z");
  const records = [rec({}), rec({ outcome: "failed" }), rec({ outcome: "error" }), rec({ ts: "2026-12-09T10:00:00.000Z" }), rec({ model: "openrouter/c", free: false, costUsd: 0.4 }), rec({ model: "opencode/x-free" })];
  it("counts only today's OpenRouter free requests", () => {
    expect(freeOpenRouterRequestsToday(records, now)).toBe(30);
  });
  it("sums today's spend", () => {
    expect(spentToday(records, now)).toBeCloseTo(0.4);
  });
  it("leaves provider errors out of the pass rate", () => {
    expect(statsFor(records, "p", "openrouter/a:free")).toMatchObject({ attempts: 3, passes: 2 });
  });
  it("counts timeouts and budget stops as failures, and their cost in the average", () => {
    const rs = [rec({ model: "m", costUsd: 0.1 }), rec({ model: "m", outcome: "timeout", costUsd: 0.2 }), rec({ model: "m", outcome: "over_budget", costUsd: 0.9 }), rec({ model: "m", outcome: "interrupted", costUsd: 5 })];
    const s = statsFor(rs, "p", "m");
    expect(s).toMatchObject({ attempts: 3, passes: 1 });
    expect(s.avgCostUsd).toBeCloseTo(0.4);
  });
  it("does not credit a pass that changed the checks", () => {
    expect(statsFor([rec({ model: "m", suspect: true })], "p", "m")).toMatchObject({ attempts: 1, passes: 0 });
  });
  it("skips unreadable ledger lines instead of failing", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ladder-ledger-")), "l.jsonl");
    writeFileSync(file, JSON.stringify(rec({})) + "\n{\"ts\":\"2026-12-1\n" + JSON.stringify(rec({ costUsd: null as unknown as number })) + "\n");
    const read = readLedger(file);
    expect(read).toHaveLength(2);
    expect(read[1]?.costUsd).toBe(0);
  });
});

describe("file classification", () => {
  it("spots secret files but not examples", () => {
    expect([".env", "apps/web/.env.local", ".env.production", ".envrc", ".dev.vars", "certs/server.pem", "id.key"].every(isSecretFile)).toBe(true);
    expect([".env.example", "src/env.ts", ".envrc.md", "src/keyboard.ts"].some(isSecretFile)).toBe(false);
  });
  it("spots test files", () => {
    expect(["src/a.test.ts", "__tests__/b.tsx", "e2e/c.spec.js", "pkg/x_test.go", "tests/test_x.py"].every(isTestFile)).toBe(true);
    expect(isTestFile("src/contest.ts")).toBe(false);
  });
  it("spots files that define what passing means", () => {
    expect(["package.json", "apps/web/tsconfig.json", "vitest.config.mts", "jest.config.ts", "src/__snapshots__/a.test.ts.snap", ".github/workflows/ci.yml"].every(isCheckConfig)).toBe(true);
    expect(["src/config.ts", "README.md"].some(isCheckConfig)).toBe(false);
  });
});

describe("change summary", () => {
  it("flags edited, deleted and renamed tests but not new ones, and survives odd file names", () => {
    const r = parseNameStatus(["A", "src/new.test.ts", "M", "src/old.test.ts", "D", "src/gone.spec.ts", "R090", "src/a.test.ts", "src/b.test.ts", "M", "caf\u00e9 notes/code.ts", "M", "package.json", ""].join("\0"));
    expect(r.files).toEqual(["src/new.test.ts", "src/old.test.ts", "src/gone.spec.ts", "src/b.test.ts", "caf\u00e9 notes/code.ts", "package.json"]);
    expect(r.alteredTests).toEqual(["src/old.test.ts", "src/gone.spec.ts", "src/a.test.ts"]);
    expect(r.alteredCheckConfig).toEqual(["package.json"]);
  });
});

describe("line counts", () => {
  it("reads added and removed lines, including renames and binary files", () => {
    const m = parseNumstat(["3\t1\tsrc/a.ts", "-\t-\tlogo.png", "2\t0\t", "old.ts", "new.ts", ""].join("\0"));
    expect(m.get("src/a.ts")).toEqual({ added: 3, removed: 1 });
    expect(m.get("logo.png")).toEqual({ added: 0, removed: 0 });
    expect(m.get("new.ts")).toEqual({ added: 2, removed: 0 });
  });
});

describe("config", () => {
  const base = { budget: { perTaskUsd: 1, perDayUsd: 2 }, openRouterFreeDailyRequests: 1, attemptTimeoutMinutes: 1, verifyTimeoutMinutes: 1, roundsPerModel: 1, ladder: [{ name: "a", models: ["x"] }] };
  it("turns the sandbox on unless explicitly switched off", () => {
    expect(parseConfig(base).sandbox).toBe("on");
    expect(parseConfig({ ...base, sandbox: "off" }).sandbox).toBe("off");
    expect(parseConfig({ ...base, sandbox: "relaxed" }).sandbox).toBe("relaxed");
    expect(() => parseConfig({ ...base, sandbox: "maybe" })).toThrow(/sandbox/);
  });
  it("accepts the shipped default config", () => {
    const shipped = JSON.parse(readFileSync(new URL("../ladder.config.json", import.meta.url), "utf8")) as unknown;
    expect(parseConfig(shipped).ladder.length).toBeGreaterThan(0);
  });
  it("rejects a project with no allowFree decision", () => {
    expect(() => parseProjects({ p: { path: "/x", verify: ["t"] } })).toThrow(/allowFree/);
  });
});

describe("sandbox rules", () => {
  const spec = { workspace: "/w/copy", projectPath: "/w/project", extraRead: [] };

  it("allows nothing unless named, and closes the ports already in use on this computer", () => {
    const profile = buildProfile(spec, [5432, 8080]);
    expect(profile).toContain("(deny default)");
    expect(profile).not.toContain("(allow default)");
    expect(profile).toContain('(deny network-outbound (remote ip "localhost:5432"))');
    expect(profile).toContain("(vnode-type SYMLINK)");
    // The rule that used to let caches inside the real project's dependencies be written is gone.
    expect(profile).not.toMatch(/allow file-write.*node_modules/);
  });

  it("closes loopback altogether when the ports in use cannot be listed", () => {
    const lines = buildProfile(spec, null).split("\n");
    expect(lines.indexOf('(deny network-outbound (remote ip "localhost:*"))')).toBeGreaterThan(lines.indexOf('(allow network-outbound (remote ip "localhost:*"))'));
  });

  it("keeps the looser rules available for projects that need them", () => {
    const profile = buildProfile({ ...spec, relaxed: true }, []);
    expect(profile).toContain("(allow default)");
    expect(profile).toContain("(deny job-creation)");
  });

  it("does not open the cache folders as a whole", () => {
    const profile = buildProfile(spec, []);
    expect(profile).not.toMatch(/\/\.cache"\)/);
    expect(profile).not.toMatch(/Library\/Caches"\)/);
    expect(profile).toContain("/.cache/pnpm");
  });

  it("builds a Linux filter that refuses link creation, for the processors it knows", () => {
    // 8 bytes an instruction: load type, compare, load request, the checks, allow, refuse.
    expect(noSymlinkFilter("x64")?.length).toBe((3 + 4 + 2) * 8);
    expect(noSymlinkFilter("arm64")?.length).toBe((3 + 2 + 2) * 8);
    expect(noSymlinkFilter("riscv64")).toBeUndefined();
    // Anything built for another processor type jumps straight to "refuse", the last instruction.
    const x64 = noSymlinkFilter("x64") as Buffer;
    expect(1 + 1 + x64.readUInt8(8 + 3)).toBe(x64.length / 8 - 1);
  });

  it("no longer writes into the real project's dependencies on Linux", () => {
    expect(buildBwrapArgs(spec, []).join(" ")).not.toMatch(/--bind \S*node_modules/);
  });
});

describe("links and enclosing repositories", () => {
  it("finds links that lead out of a folder, and ignores ones that stay inside", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-links-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "real.txt"), "x");
    symlinkSync("../real.txt", join(dir, "sub", "inside"));
    symlinkSync("/etc/hosts", join(dir, "sub", "outside"));
    symlinkSync("../../elsewhere", join(dir, "sub", "climbs-out"));
    expect(outsideLinks(dir).sort()).toEqual([join("sub", "climbs-out"), join("sub", "outside")]);
  });

  it("notices a git repository above a folder", () => {
    const top = mkdtempSync(join(tmpdir(), "ladder-repo-"));
    mkdirSync(join(top, "a", "b"), { recursive: true });
    expect(enclosingRepo(join(top, "a", "b"))).toBeUndefined();
    mkdirSync(join(top, ".git"));
    expect(enclosingRepo(join(top, "a", "b"))).toBe(top);
  });
});
