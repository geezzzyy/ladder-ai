import { checkPages, OPENS_CHECK } from "./pagecheck.js";
import { limitText, type JobLimits } from "./limits.js";
import { baseEnv, runProc } from "./proc.js";
import { SANDBOX_ENV, wrap } from "./sandbox.js";

export interface VerifyResult {
  passed: boolean;
  failedCommand?: string;
  /** Tail of the failing command's output, fed back to the model on the next round. */
  output: string;
  timedOut: boolean;
  /** Set when the pages were checked: really opened, or (with no browser installed) only read. */
  opened?: "browser" | "files";
  /** A picture of the front page at phone size (WebP). */
  picture?: Buffer;
}

/**
 * Runs each check in order and stops at the first failure. With a sandbox
 * profile the checks run inside it, because they execute model-written code.
 * Pages are opened by a browser instead, which confines them itself; `known`
 * names problems they already had. With `limits`, each check is held to them.
 */
export async function verify(dir: string, commands: string[], timeoutMs: number, sandboxProfile?: string, known: ReadonlySet<string> = new Set(), limits?: JobLimits): Promise<VerifyResult> {
  const env = baseEnv();
  env.CI = "1"; // Stops test runners from entering watch mode and waiting forever.
  if (sandboxProfile !== undefined) Object.assign(env, SANDBOX_ENV);
  let looked: Pick<VerifyResult, "opened" | "picture"> = {};
  for (const cmd of commands) {
    if (cmd === OPENS_CHECK) {
      const report = await checkPages(dir, [], limits);
      const fresh = report.problems.filter((p) => !known.has(p.key));
      if (fresh.length > 0) return { passed: false, failedCommand: cmd, output: fresh.slice(0, 20).map((p) => `- ${p.text}`).join("\n"), timedOut: false };
      looked = { opened: report.how, ...(report.picture ? { picture: report.picture } : {}) };
      continue;
    }
    const [bin, args] = sandboxProfile !== undefined ? wrap(sandboxProfile, "/bin/sh", ["-c", cmd]) : ["/bin/sh", ["-c", cmd]];
    const res = await runProc(bin, args, { cwd: dir, env, timeoutMs, ...(limits !== undefined ? { limits: { ...limits, watch: [dir] } } : {}) });
    // Said to the model in words, so its next attempt can use less instead of guessing why the checks died.
    if (res.limit !== undefined && limits !== undefined) return { passed: false, failedCommand: cmd, output: `The check was ${limitText(res.limit, limits)}.\n${res.stderr.trim().slice(-1500)}`.trim(), timedOut: false };
    if (res.timedOut || res.code !== 0) {
      // Tails are taken separately so a noisy stderr cannot push the real failure out.
      const output = `${res.stdout.trim().slice(-4000)}\n${res.stderr.trim().slice(-2000)}`.trim();
      return { passed: false, failedCommand: cmd, output, timedOut: res.timedOut };
    }
  }
  return { passed: true, output: "", timedOut: false, ...looked };
}
