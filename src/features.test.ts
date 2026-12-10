import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOpencodeConfig } from "./agent.js";
import { parseConfig } from "./config.js";
import { endpointModels } from "./endpoints.js";
import { buildPlanPrompt } from "./engine.js";
import { loginWithOpenRouter, pkcePair, saveKey, setEnvLine } from "./login.js";
import { describePullRequest, openPullRequest } from "./pr.js";
import { parseAccount } from "./catalog.js";
import { availableModels, buildLineup, nothingReadyMessage, NO_KEY_REASON } from "./lineup.js";
import { reserve, reservedByOthers } from "./reserve.js";
import { expandModels, plan } from "./router.js";
import { sandboxAvailable, writeSandbox } from "./sandbox.js";
import type { Config, ModelInfo } from "./types.js";
import { verify } from "./verify.js";
import { applyPatch, revertPatch } from "./workspace.js";
import { createHash } from "node:crypto";

const base = { budget: { perTaskUsd: 1, perDayUsd: 2 }, openRouterFreeDailyRequests: 50, attemptTimeoutMinutes: 5, verifyTimeoutMinutes: 5, roundsPerModel: 1 };
const withEndpoint = (e: object): unknown => ({ ...base, ladder: [{ name: "own", models: ["box/qwen"] }], endpoints: [{ name: "box", baseUrl: "http://localhost:11434/v1", models: [{ id: "qwen" }], ...e }] });

describe("custom endpoints", () => {
  it("treats a server on this machine as private and free by default", () => {
    const [ep] = parseConfig(withEndpoint({})).endpoints;
    expect(ep).toMatchObject({ name: "box", private: true, baseUrl: "http://localhost:11434/v1" });
    const [m] = endpointModels(parseConfig(withEndpoint({})).endpoints, {});
    expect(m).toMatchObject({ id: "box/qwen", provider: "custom", free: true, sharesPrompts: false, usable: true });
  });

  it("treats a remote server as someone else's unless told otherwise", () => {
    expect(parseConfig(withEndpoint({ baseUrl: "https://gpu.example.com/v1" })).endpoints[0]?.private).toBe(false);
    expect(parseConfig(withEndpoint({ baseUrl: "https://gpu.example.com/v1", private: true })).endpoints[0]?.private).toBe(true);
  });

  it("refuses to send code over an unencrypted connection to another machine", () => {
    expect(() => parseConfig(withEndpoint({ baseUrl: "http://gpu.example.com/v1" }))).toThrow(/https/);
    expect(() => parseConfig(withEndpoint({ baseUrl: "http://localhost.evil.com/v1" }))).toThrow(/https/);
  });

  it("rejects names that clash with built-in providers and keys pasted where a variable name belongs", () => {
    expect(() => parseConfig(withEndpoint({ name: "openrouter" }))).toThrow(/built-in/);
    expect(() => parseConfig(withEndpoint({ apiKeyEnv: "sk-live-abc123" }))).toThrow(/NAME of an environment variable/);
    expect(() => parseConfig(withEndpoint({ name: "Bad Name" }))).toThrow(/lower-case/);
  });

  it("marks a model unusable until its key variable is set", () => {
    const eps = parseConfig(withEndpoint({ apiKeyEnv: "BOX_KEY" })).endpoints;
    expect(endpointModels(eps, {})[0]).toMatchObject({ usable: false, unusableReason: "BOX_KEY is not set" });
    expect(endpointModels(eps, { BOX_KEY: "x" })[0]?.usable).toBe(true);
  });

  it("keeps a lender's endpoint away from projects that have not opted in, but lets a private one through", () => {
    const run = (priv: boolean, allowFree: boolean): { candidates: unknown[]; skipped: { reason: string }[] } => {
      const cfg = parseConfig(withEndpoint({ baseUrl: "https://gpu.example.com/v1", private: priv }));
      return plan({ ladder: cfg.ladder, catalog: endpointModels(cfg.endpoints, {}), allowFree, stats: () => ({ attempts: 0, passes: 0, avgCostUsd: 0 }), freeRequestsToday: 0, freeDailyCap: 50, budgetUsd: 1 });
    };
    expect(run(false, false).candidates).toHaveLength(0);
    expect(run(false, false).skipped[0]?.reason).toMatch(/not marked private/);
    expect(run(false, true).candidates).toHaveLength(1);
    expect(run(true, false).candidates).toHaveLength(1);
  });

  it("budgets a priced endpoint like any paid model", () => {
    const cfg = parseConfig(withEndpoint({ models: [{ id: "qwen", inputUsdPerM: 10, outputUsdPerM: 10 }] }));
    const r = plan({ ladder: cfg.ladder, catalog: endpointModels(cfg.endpoints, {}), allowFree: true, stats: () => ({ attempts: 0, passes: 0, avgCostUsd: 0 }), freeRequestsToday: 0, freeDailyCap: 50, budgetUsd: 1 });
    expect(r.skipped[0]?.reason).toMatch(/exceeds remaining budget/);
  });

  it("tells OpenCode where the server is without writing the key to disk", () => {
    const [m] = endpointModels(parseConfig(withEndpoint({ apiKeyEnv: "BOX_KEY" })).endpoints, { BOX_KEY: "super-secret" });
    if (!m) throw new Error("no model");
    const text = JSON.stringify(buildOpencodeConfig(["npm test"], m));
    expect(text).toContain('"baseURL":"http://localhost:11434/v1"');
    expect(text).toContain("{env:BOX_KEY}");
    // In a real run a pass stands in for the key, and requests go to the key keeper on this machine.
    const viaPass = JSON.stringify(buildOpencodeConfig(["npm test"], m, undefined, false, { baseUrl: "http://127.0.0.1:9/abc", token: "a-pass" }));
    expect(viaPass).toContain('"baseURL":"http://127.0.0.1:9/abc"');
    expect(viaPass).toContain('"apiKey":"a-pass"');
    expect(viaPass).not.toMatch(/super-secret|localhost:11434|BOX_KEY/);
    expect(text).not.toContain("super-secret");
  });
});

describe("plan mode", () => {
  it("asks for a plan and forbids doing the work", () => {
    const p = buildPlanPrompt("add rate limiting", "");
    expect(p).toContain("do not carry it out: add rate limiting");
    expect(p).toContain("cannot change files");
  });
});

describe("sign in with OpenRouter", () => {
  let server: Server | undefined;
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ladder-login-")); });
  afterEach(() => { server?.close(); rmSync(dir, { recursive: true, force: true }); });

  /** Stands in for OpenRouter: hands out a key only for a verifier matching the challenge it was shown. */
  function fakeOpenRouter(): Promise<string> {
    let challenge = "";
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        const b = JSON.parse(body) as { code: string; code_verifier: string };
        const ok = b.code === "the-code" && createHash("sha256").update(b.code_verifier).digest("base64url") === challenge;
        res.writeHead(ok ? 200 : 403, { "Content-Type": "application/json" }).end(JSON.stringify(ok ? { key: "sk-test-key" } : {}));
      });
    });
    (server as Server & { setChallenge?: (c: string) => void }).setChallenge = (c) => { challenge = c; };
    return new Promise((done) => server?.listen(0, "127.0.0.1", () => { const a = server?.address(); done(`http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`); }));
  }
  const setChallenge = (c: string): void => (server as Server & { setChallenge: (c: string) => void }).setChallenge(c);

  it("derives the challenge from the verifier", () => {
    const { verifier, challenge } = pkcePair();
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
  });

  it("exchanges the code from the browser for a key", async () => {
    const baseUrl = await fakeOpenRouter();
    const key = await loginWithOpenRouter({
      baseUrl, timeoutMs: 5000, limitUsd: 5,
      onUrl: (u) => {
        const url = new URL(u);
        expect(url.pathname).toBe("/auth");
        expect(url.searchParams.get("limit")).toBe("5.00");
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        setChallenge(url.searchParams.get("code_challenge") ?? "");
        const cb = new URL(url.searchParams.get("callback_url") ?? "");
        expect(cb.hostname).toBe("localhost");
        // The provider is not relied on to repeat anything: the address alone carries the secret.
        cb.searchParams.set("code", "the-code");
        void fetch(cb);
      },
    });
    expect(key).toBe("sk-test-key");
  });

  it("ignores a callback that does not carry the right state", async () => {
    const baseUrl = await fakeOpenRouter();
    const attempt = loginWithOpenRouter({
      baseUrl, timeoutMs: 400,
      onUrl: (u) => {
        const cb = new URL(new URL(u).searchParams.get("callback_url") ?? "");
        cb.pathname = "/callback/guessed";
        cb.searchParams.set("code", "attacker-code");
        void fetch(cb).then((r) => expect(r.status).toBe(400));
      },
    });
    await expect(attempt).rejects.toThrow(/timed out/);
  });

  it("saves the key readable only by its owner, keeps other settings, and can remove it", () => {
    // Not named ".env": when these tests run inside ladder's sandbox, files of that name cannot be read back.
    const env = join(dir, "home", "keys");
    mkdirSync(join(dir, "home"));
    writeFileSync(env, "OTHER=1\nOPENROUTER_API_KEY=old\n", { mode: 0o644 });
    saveKey(env, "new");
    expect(readFileSync(env, "utf8")).toBe("OTHER=1\nOPENROUTER_API_KEY=new\n");
    expect(statSync(env).mode & 0o777).toBe(0o600);
    saveKey(env, undefined);
    expect(readFileSync(env, "utf8")).toBe("OTHER=1\n");
    expect(setEnvLine("", "A", undefined)).toBe("");
  });
});

describe("undo and pull requests", () => {
  let root: string;
  let project: string;
  let patch: string;
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-pr-test-")));
    project = join(root, "project");
    mkdirSync(project);
    writeFileSync(join(project, "a.txt"), "one\n");
    git(project, "init", "-q", "-b", "main");
    git(project, "config", "user.name", "t");
    git(project, "config", "user.email", "t@t");
    git(project, "add", "-A");
    git(project, "commit", "-qm", "init");
    writeFileSync(join(project, "a.txt"), "two\n");
    writeFileSync(join(project, "new.txt"), "added\n");
    git(project, "add", "-A");
    patch = join(root, "change.patch");
    writeFileSync(patch, git(project, "diff", "--cached"));
    git(project, "reset", "-q", "--hard");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("takes an applied change back out, including files it created", async () => {
    await applyPatch(project, patch);
    expect(existsSync(join(project, "new.txt"))).toBe(true);
    await revertPatch(project, patch);
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(project, "new.txt"))).toBe(false);
  });

  it("refuses to undo once the files have been edited further, and touches nothing", async () => {
    await applyPatch(project, patch);
    writeFileSync(join(project, "a.txt"), "three\n");
    await expect(revertPatch(project, patch)).rejects.toThrow();
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("three\n");
    expect(existsSync(join(project, "new.txt"))).toBe(true);
  });

  it("pushes the change on its own branch and leaves the working folder alone", async () => {
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", remote);
    git(project, "remote", "add", "origin", remote);
    writeFileSync(join(project, "wip.txt"), "my unsaved work\n"); // uncommitted work must survive
    const gh = join(root, "fake-gh.js");
    writeFileSync(gh, `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(join(root, "gh-args.json"))}, JSON.stringify(process.argv.slice(2)));\nconsole.log("https://example.test/pr/1");\n`);
    chmodSync(gh, 0o755);

    const pr = await openPullRequest({ projectPath: project, patchPath: patch, runId: "r1", task: "change a to two\nand add a file", model: "box/qwen", checks: ["npm test"], ghBin: gh });
    expect(pr).toEqual({ branch: "ladder/r1", url: "https://example.test/pr/1" });
    expect(git(remote, "show", "ladder/r1:a.txt")).toBe("two\n");
    expect(git(remote, "log", "-1", "--format=%s", "ladder/r1").trim()).toBe("change a to two");
    expect(git(project, "branch", "--show-current").trim()).toBe("main");
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(project, "wip.txt"), "utf8")).toBe("my unsaved work\n");
    expect(git(project, "worktree", "list").trim().split("\n")).toHaveLength(1);
    const args = JSON.parse(readFileSync(join(root, "gh-args.json"), "utf8")) as string[];
    expect(args.slice(0, 4)).toEqual(["pr", "create", "--head", "ladder/r1"]);
  });

  it("can be tried again after the push worked but the pull request did not", async () => {
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", remote);
    git(project, "remote", "add", "origin", remote);
    const gh = join(root, "gh-good");
    writeFileSync(gh, "#!/bin/sh\necho https://example.test/pr/1\n");
    chmodSync(gh, 0o755);
    const bad = join(root, "gh-bad");
    writeFileSync(bad, "#!/bin/sh\necho 'not signed in' >&2\nexit 1\n");
    chmodSync(bad, 0o755);
    const ask = { projectPath: project, patchPath: patch, runId: "r9", task: "t", model: "m", checks: ["npm test"] };
    await expect(openPullRequest({ ...ask, ghBin: bad })).rejects.toThrow(/pushed as the branch "ladder\/r9".*not signed in/s);
    expect(await openPullRequest({ ...ask, ghBin: gh })).toEqual({ branch: "ladder/r9", url: "https://example.test/pr/1" });
  });

  it("cleans up the branch when there is nowhere to push", async () => {
    await expect(openPullRequest({ projectPath: project, patchPath: patch, runId: "r2", task: "t", model: "m", checks: [], ghBin: "gh" })).rejects.toThrow(/origin/);
    git(project, "remote", "add", "origin", join(root, "missing.git"));
    await expect(openPullRequest({ projectPath: project, patchPath: patch, runId: "r2", task: "t", model: "m", checks: [], ghBin: "gh" })).rejects.toThrow();
    expect(git(project, "branch", "--list", "ladder/*").trim()).toBe("");
    expect(git(project, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("keeps the pull request title to one short line", () => {
    const d = describePullRequest(`${"x".repeat(100)}\nmore`, "m", ["npm test"]);
    expect(d.title.length).toBeLessThanOrEqual(70);
    expect(d.body).toContain("`npm test`");
  });
});

const m = (id: string, over: Partial<ModelInfo> = {}): ModelInfo => ({ id, provider: id.startsWith("openrouter/") ? "openrouter" : "opencode", free: true, inputUsdPerM: 0, outputUsdPerM: 0, context: 1, tools: true, usable: true, ...over });
const noStats = (): { attempts: number; passes: number; avgCostUsd: number } => ({ attempts: 0, passes: 0, avgCostUsd: 0 });

describe("the model line-up", () => {
  const cfg: Config = parseConfig({ ...base, ladder: [{ name: "free", models: ["opencode/*-free", "openrouter/a:free"] }, { name: "paid", models: ["openrouter/b"] }] });
  const catalog = [m("opencode/x-free"), m("opencode/y-free"), m("opencode/z-pro", { free: false }), m("openrouter/a:free"), m("openrouter/b", { free: false, inputUsdPerM: 0.1, outputUsdPerM: 1 })];
  const lineup = (models: ModelInfo[], allowFree: boolean): ReturnType<typeof buildLineup> => buildLineup({ config: cfg, models, allowFree, stats: noStats, freeRequestsToday: 0, freeDailyCap: 50, budgetUsd: 1 });

  it("picks up every free built-in model through a pattern, and nothing that is not free", () => {
    expect(expandModels(["opencode/*-free", "openrouter/a:free"], catalog.map((c) => c.id))).toEqual(["opencode/x-free", "opencode/y-free", "openrouter/a:free"]);
    expect(expandModels(["opencode/*-free"], ["openrouter/vendor/thing-free"])).toEqual(["opencode/*-free"]);
  });

  it("says which models are ready and counts them", () => {
    const l = lineup(availableModels(cfg, catalog, {}, { creditUsd: 5 }), true);
    expect([l.ready, l.total]).toEqual([4, 4]);
    expect(l.tiers[1]?.models[0]).toMatchObject({ id: "openrouter/b", free: false, ready: true, inputUsdPerM: 0.1 });
  });

  it("holds paid models back when the account has no credit, and says how to fix it", () => {
    const l = lineup(availableModels(cfg, catalog, {}, { creditUsd: -0.001 }), false);
    expect(l.ready).toBe(0);
    expect(l.tiers[1]?.models[0]).toMatchObject({ ready: false, blocker: "needs_credit" });
    expect(l.tiers[0]?.models[0]?.blocker).toBe("not_allowed");
    const msg = nothingReadyMessage(l);
    expect(msg).toContain("openrouter.ai/credits");
    expect(msg).toContain("allow free models");
  });

  it("tries only the best few of a crowded tier and keeps the rest standing by", () => {
    const l = buildLineup({ config: { ...cfg, modelsPerTier: 1 }, models: availableModels(cfg, catalog, {}, { creditUsd: 5 }), allowFree: true, stats: noStats, freeRequestsToday: 0, freeDailyCap: 50, budgetUsd: 1 });
    expect(l.tiers[0]?.models.map((x) => [x.ready, x.standby])).toEqual([[true, false], [true, true], [true, true]]);
    const p = plan({ ladder: cfg.ladder, catalog, allowFree: true, stats: noStats, freeRequestsToday: 0, freeDailyCap: 50, budgetUsd: 1, perTier: 1 });
    expect(p.candidates.map((c) => c.model.id)).toEqual(["opencode/x-free", "openrouter/b"]);
  });

  it("does not hold paid models back when the balance could not be read", () => {
    expect(lineup(availableModels(cfg, catalog, {}, {}), true).ready).toBe(4);
  });

  it("points at connecting OpenRouter when the key is what is missing", () => {
    const noKey = catalog.map((c) => (c.provider === "openrouter" ? { ...c, usable: false, unusableReason: NO_KEY_REASON } : c));
    const l = lineup(availableModels(cfg, noKey, {}, {}), false);
    expect(nothingReadyMessage(l)).toContain("ladder login");
  });

  it("reads the balance and free allowance from OpenRouter, ignoring anything malformed", () => {
    expect(parseAccount({ data: { free_model_daily_requests: { used: 9, limit: 50 }, limit_remaining: 99.5 } }, { data: { total_credits: 10, total_usage: 2.5 } })).toEqual({ freeQuota: { used: 9, limit: 50 }, keyLimitLeftUsd: 99.5, creditUsd: 7.5 });
    expect(parseAccount(null, { data: { total_credits: "lots" } })).toEqual({});
  });
});

describe("budget held by runs in progress", () => {
  it("counts what other live processes have set aside, and forgets dead ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-reserve-"));
    try {
      const release = reserve(dir, 0.5);
      expect(reservedByOthers(dir)).toBe(0); // our own note is not "others"
      writeFileSync(join(dir, "reserve-1-aaaaaa.json"), JSON.stringify({ pid: 1, usd: 0.25 })); // pid 1 is always alive
      writeFileSync(join(dir, "reserve-999999999-bbbbbb.json"), JSON.stringify({ pid: 999999999, usd: 9 }));
      writeFileSync(join(dir, "reserve-2-cccccc.json"), "not json");
      expect(reservedByOthers(dir)).toBe(0.25);
      expect(existsSync(join(dir, "reserve-999999999-bbbbbb.json"))).toBe(false);
      release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("git inside the sandbox", () => {
  it.skipIf(!sandboxAvailable())("lets checks use git even though the personal git settings are hidden", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-git-sb-")));
    try {
      const ws = join(root, "ws");
      mkdirSync(ws);
      const sb = writeSandbox(join(root, "run"), "t", { workspace: ws, projectPath: ws, extraRead: [] });
      const v = await verify(ws, ["git init -q && git commit -q --allow-empty -m first && git log --format=%an"], 30_000, sb.profilePath);
      expect(v.output).toBe("");
      expect(v.passed).toBe(true);
      expect(readFileSync(sb.shellPath, "utf8")).toContain("GIT_CONFIG_GLOBAL=/dev/null");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
