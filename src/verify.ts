import { checkPages, OPENS_CHECK } from "./pagecheck.js";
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
 * names problems they already had.
 */
export async function verify(dir: string, commands: string[], timeoutMs: number, sandboxProfile?: string, known: ReadonlySet<string> = new Set()): Promise<VerifyResult> {
  const env = baseEnv();
  env.CI = "1"; // Stops test runners from entering watch mode and waiting forever.
  if (sandboxProfile !== undefined) Object.assign(env, SANDBOX_ENV);
  let looked: Pick<VerifyResult, "opened" | "picture"> = {};
  for (const cmd of commands) {
    if (cmd === OPENS_CHECK) {
      const report = await checkPages(dir);
      const fresh = report.problems.filter((p) => !known.has(p.key));
      if (fresh.length > 0) return { passed: false, failedCommand: cmd, output: fresh.slice(0, 20).map((p) => `- ${p.text}`).join("\n"), timedOut: false };
      looked = { opened: report.how, ...(report.picture ? { picture: report.picture } : {}) };
      continue;
    }
    const [bin, args] = sandboxProfile !== undefined ? wrap(sandboxProfile, "/bin/sh", ["-c", cmd]) : ["/bin/sh", ["-c", cmd]];
    const res = await runProc(bin, args, { cwd: dir, env, timeoutMs });
    if (res.timedOut || res.code !== 0) {
      // Tails are taken separately so a noisy stderr cannot push the real failure out.
      const output = `${res.stdout.trim().slice(-4000)}\n${res.stderr.trim().slice(-2000)}`.trim();
      return { passed: false, failedCommand: cmd, output, timedOut: res.timedOut };
    }
  }
  return { passed: true, output: "", timedOut: false, ...looked };
}
