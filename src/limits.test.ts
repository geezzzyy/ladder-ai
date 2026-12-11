import { existsSync, writeFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jobLimits, parseConfig } from "./config.js";
import { DEFAULT_LIMITS, limitsUnavailable, limitText, type JobLimits } from "./limits.js";
import { baseEnv, runProc } from "./proc.js";
import { findBrowser } from "./browser.js";
import { checkPages } from "./pagecheck.js";
import { verify } from "./verify.js";

const BASE = { budget: { perTaskUsd: 1, perDayUsd: 1 }, openRouterFreeDailyRequests: 50, attemptTimeoutMinutes: 5, verifyTimeoutMinutes: 5, roundsPerModel: 1, ladder: [{ name: "free", models: ["a/b"] }] };

describe("limits in the config", () => {
  it("are on by default for a sealed agent and off otherwise", () => {
    expect(jobLimits(parseConfig(BASE))).toBeUndefined();
    expect(jobLimits(parseConfig({ ...BASE, sealAgent: true }))).toEqual(DEFAULT_LIMITS);
  });
  it("can be set, in part, or turned off by name", () => {
    expect(jobLimits(parseConfig({ ...BASE, limits: { memoryMb: 800 } }))).toEqual({ ...DEFAULT_LIMITS, memoryMb: 800 });
    expect(jobLimits(parseConfig({ ...BASE, sealAgent: true, limits: "off" }))).toBeUndefined();
  });
  it("refuse values no job could start under", () => {
    expect(() => parseConfig({ ...BASE, limits: { memoryMb: 10 } })).toThrow(/at least 256/);
    expect(() => parseConfig({ ...BASE, limits: { diskMb: 0 } })).toThrow(/more than 0/);
    expect(() => parseConfig({ ...BASE, limits: "none" })).toThrow(/"off"/);
  });
});

it.skipIf(limitsUnavailable() === undefined)("a command that was promised limits does not run without them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-limits-"));
  await expect(runProc("/bin/sh", ["-c", `touch ${join(dir, "ran")}`], { cwd: dir, env: baseEnv(), timeoutMs: 10_000, limits: { ...DEFAULT_LIMITS, watch: [dir] } })).rejects.toThrow(/job limits need/);
  expect(existsSync(join(dir, "ran"))).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

// The build check sets this where limits must work, so a broken set-up cannot pass by skipping every test below.
it.runIf(process.env.LADDER_REQUIRE_LIMITS === "1")("limits can be enforced here", () => { expect(limitsUnavailable()).toBeUndefined(); });

// Runs where ladder has a control group of its own: a Linux service with Delegate=yes, or a privileged container.
describe.skipIf(limitsUnavailable() !== undefined)("a job held to limits", () => {
  let dir: string;
  const small: JobLimits = { memoryMb: 256, cpus: 1, processes: 64, diskMb: 10 };
  const run = (script: string, limits: JobLimits = small, timeoutMs = 60_000): ReturnType<typeof runProc> =>
    runProc("/bin/sh", ["-c", script], { cwd: dir, env: baseEnv(), timeoutMs, limits: { ...limits, watch: [dir] } });
  const cages = (): string[] => {
    const own = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1] ?? "";
    return readdirSync(join("/sys/fs/cgroup", own, "..")).filter((n) => n.startsWith(`ladder-job-${process.pid}-`));
  };

  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "ladder-limits-"))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("runs an ordinary command untouched, and leaves no cage behind", async () => {
    const res = await run("echo hello; node -e 'console.log(1+1)'");
    expect(res).toMatchObject({ code: 0, timedOut: false });
    expect(res.limit).toBeUndefined();
    expect(res.stdout).toBe("hello\n2\n");
    await new Promise((r) => setTimeout(r, 1500));
    expect(cages()).toEqual([]);
  });

  it("is stopped when it takes too much memory, and everything it started with it", async () => {
    const started = Date.now();
    const res = await run(`(sleep 300; echo survived > ${dir}/late) & node -e 'const a=[]; for(;;) a.push(Buffer.alloc(16*1024*1024, 1))'`);
    expect(res.limit).toBe("memory");
    expect(res.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  // Containers often give /dev/shm too little room to reach the limit at all.
  const shmMb = existsSync("/dev/shm") ? (statfsSync("/dev/shm").bavail * statfsSync("/dev/shm").bsize) / 1024 / 1024 : 0;
  it.skipIf(shmMb < 400)("cannot fill memory through scratch files either", async () => {
    // /tmp in a sealed box is memory; here /dev/shm stands for it.
    const res = await run("dd if=/dev/zero of=/dev/shm/ladder-limits-fill bs=1M count=600 2>&1; rm -f /dev/shm/ladder-limits-fill", { ...small, diskMb: 2000 });
    rmSync("/dev/shm/ladder-limits-fill", { force: true });
    expect(res.limit).toBe("memory");
  });

  it("cannot start processes without end", async () => {
    const res = await run("i=0; while [ $i -lt 300 ]; do sleep 20 & i=$((i+1)); done; wait");
    expect(res.limit).toBe("processes");
    expect(res.code).not.toBe(0);
  });

  it("is stopped when its files grow past the allowance", async () => {
    const started = Date.now();
    const res = await run(`i=0; while [ $i -lt 8 ]; do dd if=/dev/zero of=${dir}/f$i bs=1M count=4 2>/dev/null; i=$((i+1)); done; sleep 120`);
    expect(res.limit).toBe("disk");
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("cannot write one enormous file", async () => {
    const res = await run(`dd if=/dev/zero of=${dir}/big bs=1M count=200 2>&1`);
    expect(statSync(join(dir, "big")).size).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(res.code).not.toBe(0);
  });

  it("tells the model in words why its checks were stopped", async () => {
    const v = await verify(dir, ["node -e 'const a=[]; for(;;) a.push(Buffer.alloc(16*1024*1024, 1))'"], 60_000, undefined, new Set(), small);
    expect(v.passed).toBe(false);
    expect(v.output).toContain(limitText("memory", small));
  });

  it.skipIf(findBrowser() === undefined)("stops the hidden browser when a page fills memory, and blames the page", async () => {
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>t</title><h1>Hello</h1><script>const a=[];(function f(){for(let i=0;i<40;i++)a.push(new Uint8Array(4*1024*1024).fill(1));setTimeout(f,0)})()</script>");
    const r = await checkPages(dir, [], { ...small, memoryMb: 600, processes: 512, diskMb: 300 });
    expect(r.how).toBe("browser");
    expect(r.problems.map((p) => p.text).join("\n")).toContain("takes more memory than is allowed");
  }, 90_000);

  it.skipIf(findBrowser() === undefined)("still opens an ordinary page with the browser held to limits", async () => {
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>t</title><h1>Hello</h1>");
    const r = await checkPages(dir, [], { ...small, memoryMb: 1024, processes: 512, diskMb: 300 });
    expect(r).toMatchObject({ how: "browser", problems: [] });
  }, 90_000);
});
