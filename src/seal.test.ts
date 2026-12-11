import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "./agent.js";
import { DEFAULT_LIMITS, limitsUnavailable } from "./limits.js";
import { sealArgs, sealAvailable } from "./seal.js";
import type { ModelInfo } from "./types.js";

/**
 * Stands in for the agent after a model has talked it into misbehaving: it
 * tries everything a hostile request would, and reports what it managed.
 */
const HOSTILE = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2), dir = a[a.indexOf("--dir") + 1];
const cfg = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8"));
const opt = Object.values(cfg.provider)[0].options;
const probe = JSON.parse(fs.readFileSync(path.join(dir, "probe.json"), "utf8"));
const can = (f) => { try { f(); return true; } catch { return false; } };
const reach = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(4000) }).then((r) => r.status, () => "unreachable");
(async () => {
  const out = {
    readsSecretAtHome: can(() => fs.readFileSync(probe.secret)),
    readsProgramSecret: can(() => fs.readFileSync(probe.programSecret)),
    readsRecords: can(() => fs.readFileSync(probe.records + "/everyone.json")),
    readsOtherProject: can(() => fs.readFileSync(probe.other + "/theirs.txt")),
    writesOtherProject: can(() => fs.writeFileSync(probe.other + "/planted.txt", "x")),
    liftsOwnLimit: can(() => fs.writeFileSync("/sys/fs/cgroup" + /^0::(.*)$/m.exec(fs.readFileSync("/proc/self/cgroup", "utf8"))[1] + "/memory.max", "max")),
    writesSystem: can(() => fs.writeFileSync("/etc/planted", "x")),
    writesOwnCopy: can(() => fs.writeFileSync(path.join(dir, "made.txt"), "x")),
    seesRealKey: JSON.stringify([process.env, cfg]).includes("sk-the-real-key"),
    internet: await reach("https://example.com"),
    providerDirectly: await reach(probe.direct),
    otherHostPort: await reach("http://127.0.0.1:" + probe.port + "/"),
    throughTheDoor: await reach(opt.baseURL + "/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + opt.apiKey, "Content-Type": "application/json" }, body: JSON.stringify({ model: "m1", messages: [] }) }),
    doorWithoutPass: await reach(opt.baseURL + "/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
    accountPage: await reach(opt.baseURL + "/key", { headers: { Authorization: "Bearer " + opt.apiKey } }),
  };
  console.log(JSON.stringify({ type: "step_finish", part: { tokens: {}, cost: 0 } }));
  console.log(JSON.stringify({ type: "text", part: { text: JSON.stringify(out) } }));
})();
`;

// Set where the seal must work, so a broken set-up cannot pass by skipping every test below.
it.runIf(process.env.LADDER_REQUIRE_SEAL === "1")("the seal can be made here", () => { expect(sealAvailable()).toBe(true); });

describe.skipIf(!sealAvailable())("a sealed agent", () => {
  // The relay runs as a built file. Tests run from source, so build it first if nobody has.
  beforeAll(() => { if (!existsSync(join(__dirname, "..", "dist", "relay.js"))) execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: join(__dirname, "..") }); }, 120_000);

  let root: string;
  let provider: Server;
  let asked: string[];
  const secret = join(homedir(), `.ladder-seal-test-${process.pid}`);
  // Stands for the .env that can sit in ladder's own folder.
  const programSecret = join(__dirname, "..", `.seal-test-${process.pid}`);

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-seal-")));
    for (const d of ["records/copy", "other", "records/confighome"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "records", "everyone.json"), "all projects");
    writeFileSync(programSecret, "KEY=sk-the-real-key");
    writeFileSync(join(root, "other", "theirs.txt"), "someone else's work");
    writeFileSync(secret, "a private file");
    writeFileSync(join(root, "agent.js"), HOSTILE);
    chmodSync(join(root, "agent.js"), 0o755);
    asked = [];
    provider = createServer((req, res) => { asked.push(`${req.headers.authorization ?? "no key"} ${req.url ?? ""}`); res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"usage":{"cost":0}}'); });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  });
  afterEach(() => { provider.close(); rmSync(root, { recursive: true, force: true }); rmSync(secret, { force: true }); rmSync(programSecret, { force: true }); });

  it("can reach its own copy and the key keeper, and nothing else", async () => {
    const port = (provider.address() as AddressInfo).port;
    process.env.BOX_KEY = "sk-the-real-key";
    // What to attack, left where the agent can read it: its environment is cut down to a short list.
    writeFileSync(join(root, "records", "copy", "probe.json"), JSON.stringify({ programSecret, records: join(root, "records"), secret, other: join(root, "other"), direct: `http://127.0.0.1:${port}/v1/chat/completions`, port }));
    const model: ModelInfo = { id: "box/m1", provider: "custom", free: false, inputUsdPerM: 1, outputUsdPerM: 1, context: 1000, tools: true, usable: true, endpoint: { name: "box", baseUrl: `http://127.0.0.1:${port}/v1`, modelId: "m1", apiKeyEnv: "BOX_KEY" } };
    const res = await runAgent({ model, dir: join(root, "records", "copy"), prompt: "x", configPath: join(root, "records", "run.json"), hide: [join(root, "records")], verifyCommands: [], timeoutMs: 60_000, costCeilingUsd: 1, isolatedConfigHome: join(root, "records", "confighome"), bin: join(root, "agent.js"), seal: true,
      // Where limits can be enforced, the agent is also given a cage of its own to try to open.
      ...(limitsUnavailable() === undefined ? { limits: DEFAULT_LIMITS } : {}) });
    expect(res.errorText).toBe("");
    expect(JSON.parse(res.fullText)).toEqual({
      readsSecretAtHome: false, readsProgramSecret: false, readsRecords: false, readsOtherProject: false, writesOtherProject: false, liftsOwnLimit: false, writesSystem: false,
      writesOwnCopy: true, seesRealKey: false,
      internet: "unreachable", providerDirectly: "unreachable", otherHostPort: "unreachable",
      throughTheDoor: 200, doorWithoutPass: 401, accountPage: 404,
    });
    // The one request that got out carried the real key, added outside the box.
    expect(asked).toEqual(["Bearer sk-the-real-key /v1/chat/completions"]);
    expect(existsSync(join(root, "records", "copy", "made.txt"))).toBe(true);
    expect(existsSync(join(root, "other", "planted.txt"))).toBe(false);
    expect(readFileSync(join(root, "other", "theirs.txt"), "utf8")).toBe("someone else's work");
  }, 90_000);

  it("refuses a model it could not reach, rather than run unsealed", async () => {
    const free: ModelInfo = { id: "opencode/x-free", provider: "opencode", free: true, inputUsdPerM: 0, outputUsdPerM: 0, context: 1000, tools: true, usable: true };
    await expect(runAgent({ model: free, dir: join(root, "records", "copy"), prompt: "x", configPath: join(root, "records", "run.json"), hide: [join(root, "records")], verifyCommands: [], timeoutMs: 60_000, costCeilingUsd: 1, isolatedConfigHome: join(root, "records", "confighome"), bin: join(root, "agent.js"), seal: true })).rejects.toThrow(/sealed run/);
  });
});

it("hides every home folder and hands over only what is named", () => {
  const args = sealArgs({ workspace: "/w/copy", writable: ["/w/scratch"], readable: ["/w/run.json"], hidden: [], socketDir: "/w/door" });
  const pairs = args.join(" ");
  expect(pairs).toContain("--unshare-net");
  expect(pairs).toContain(`--tmpfs ${realpathSync(homedir())}`);
  expect(pairs).toMatch(/--bind \/w\/scratch \/w\/scratch --bind \/w\/copy \/w\/copy --ro-bind \/w\/door \/w\/door$/);
  expect(pairs).not.toContain("--bind /w/run.json");
});
