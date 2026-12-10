import { expect, it } from "vitest";
import { baseEnv, runProc } from "./proc.js";

const run = (code: string, idleMs: number): ReturnType<typeof runProc> => runProc(process.execPath, ["-e", code], { cwd: process.cwd(), env: baseEnv(), timeoutMs: 20_000, idleMs });

it("gives up on a command that has gone silent, long before its time limit", async () => {
  const started = Date.now();
  const res = await run("console.log('one'); setInterval(() => {}, 1000)", 400);
  expect(res.timedOut).toBe(true);
  expect(res.stdout).toContain("one");
  expect(Date.now() - started).toBeLessThan(5000);
});

it("leaves alone a command that keeps talking", async () => {
  const res = await run("let n = 0; const t = setInterval(() => { console.log(n); if (++n > 6) clearInterval(t); }, 150)", 600);
  expect(res).toMatchObject({ timedOut: false, code: 0 });
});
