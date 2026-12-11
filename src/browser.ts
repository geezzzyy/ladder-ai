import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { openCage, type JobLimits } from "./limits.js";
import { baseEnv } from "./proc.js";

/**
 * Opens a page in whichever Chrome-like browser is installed, out of sight,
 * to see whether it works. No browser library: the few commands needed are
 * sent straight to it. The browser gets a throwaway profile, so it has none
 * of the person's logins or history, and can reach nothing but this machine.
 */

const MAC = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
const LINUX = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The browser to use, or undefined. LADDER_BROWSER names one, or "off" to use none. */
export function findBrowser(): string | undefined {
  const chosen = process.env.LADDER_BROWSER;
  if (chosen === "off") return undefined;
  if (chosen !== undefined && chosen.length > 0) return runnable(chosen) ? chosen : undefined;
  if (process.platform === "darwin") return MAC.find(runnable);
  const dirs = (process.env.PATH ?? "").split(delimiter).filter((d) => d.length > 0);
  return LINUX.flatMap((n) => dirs.map((d) => join(d, n))).find(runnable);
}

export interface PageLook {
  /** What went wrong while it opened, as the page reported it. */
  errors: string[];
  /** True if there was nothing at all to see. */
  blank: boolean;
  /** True if it never finished opening. */
  hung: boolean;
  /** True if the browser was stopped while opening it, for taking more memory than a job is allowed. */
  overMemory?: boolean;
  /** A picture of it at phone size (WebP). */
  picture?: Buffer;
}

interface Message { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string }

const START_MS = 15_000;
const PAGE_MS = 12_000;
/** Time for a page's own scripts to do their first work after it has loaded. */
const SETTLE_MS = 700;
const NOTHING_TO_SEE = `(() => {
  const b = document.body;
  if (!b) return true;
  if (b.innerText.trim().length > 0) return false;
  return ![...b.querySelectorAll("img,svg,canvas,video,iframe,input,button,textarea,select")].some((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
})()`;

const late = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => { setTimeout(() => resolve(value), ms).unref(); });

/**
 * Looks at each address in turn. Returns undefined if the browser itself
 * would not start, so the caller can fall back rather than blame the page.
 * With `limits` the browser is held to them like any other part of a job:
 * the pages are a stranger's, and a script that fills memory must not be
 * able to take the machine with it.
 */
export async function lookAt(browser: string, urls: string[], limits?: JobLimits): Promise<PageLook[] | undefined> {
  const profile = mkdtempSync(join(tmpdir(), "ladder-browser-"));
  const cage = limits !== undefined ? openCage(limits) : undefined;
  cage?.watch([profile], () => cage.kill());
  const flags = [
    "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update",
    "--mute-audio", "--hide-scrollbars", "--use-mock-keychain", "--password-store=basic",
    // Nothing but this machine: a page must not be able to send anything out while it is being looked at.
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "about:blank",
  ];
  const [bin, args] = cage !== undefined ? cage.wrap(browser, flags) : [browser, flags];
  const child = spawn(bin, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: baseEnv(), detached: true });
  const stop = (): void => {
    cage?.kill();
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  // If ladder itself is stopped, its hidden browser must not be left behind.
  process.once("exit", stop);

  let next = 0;
  let dead = false;
  const waiting = new Map<number, (m: Message) => void>();
  let listen: (m: Message) => void = () => undefined;
  const end = (): void => { dead = true; for (const done of waiting.values()) done({ error: { message: "the browser closed" } }); waiting.clear(); };
  child.on("error", end);
  child.on("exit", end);
  const toBrowser = child.stdio[3] as Writable;
  const fromBrowser = child.stdio[4] as Readable;
  toBrowser.on("error", end);
  let rest = Buffer.alloc(0);
  fromBrowser.on("data", (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk]);
    for (let at = rest.indexOf(0); at !== -1; at = rest.indexOf(0)) {
      const text = rest.subarray(0, at).toString("utf8");
      rest = rest.subarray(at + 1);
      const m = JSON.parse(text) as Message;
      if (m.id !== undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else listen(m);
    }
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Message> => {
    if (dead) return Promise.resolve({ error: { message: "the browser closed" } });
    const id = ++next;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      toBrowser.write(`${JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })}\0`);
    });
  };

  const looks: PageLook[] = [];
  const open = async (): Promise<PageLook[] | undefined> => {
    const hello = await Promise.race([send("Browser.getVersion"), late<Message>(START_MS, { error: { message: "too slow" } })]);
    if (hello.error) return undefined;
    for (const url of urls) {
      const look = await lookAtOne(url, send, (f) => { listen = f; });
      if (!look) return undefined;
      looks.push(look);
      // A page that locked up has taken the browser's attention with it; the rest are not judged.
      if (look.hung) break;
    }
    return looks;
  };
  try {
    const all = await open();
    const hit = cage?.close();
    if (hit === "memory") {
      // The browser died of the page it was opening, which is the page's fault and not a reason to fall back.
      // A page cut off that way first looks like one that never finished; say what really happened.
      const done = looks.filter((l) => !l.hung);
      if (done.length < urls.length) return [...done, { errors: [], blank: false, hung: false, overMemory: true }];
    }
    return all;
  } finally {
    cage?.close();
    process.off("exit", stop);
    stop();
    // The browser may still be letting go of its files for a moment after it is killed.
    // If it is still not gone after that, it is left for the system to clear: a leftover temporary
    // folder is no reason to report a page that opened properly as a failure.
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* See above. */ }
  }
}

async function lookAtOne(url: string, send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Message>, onEvent: (f: (m: Message) => void) => void): Promise<PageLook | undefined> {
  const made = await send("Target.createTarget", { url: "about:blank" });
  const targetId = made.result?.targetId;
  if (typeof targetId !== "string") return undefined;
  const attached = await send("Target.attachToTarget", { targetId, flatten: true });
  const session = attached.result?.sessionId;
  if (typeof session !== "string") return undefined;

  const errors: string[] = [];
  let loaded = (): void => undefined;
  const load = new Promise<"loaded">((resolve) => { loaded = () => resolve("loaded"); });
  onEvent((m) => {
    if (m.sessionId !== session) return;
    if (m.method === "Runtime.exceptionThrown") {
      const d = m.params?.exceptionDetails as { text?: string; url?: string; lineNumber?: number; exception?: { description?: string; value?: unknown } } | undefined;
      const what = d?.exception?.description?.split("\n")[0] ?? (d?.exception?.value !== undefined ? String(d.exception.value) : d?.text ?? "a script error");
      const where = d?.url ? ` (${d.url.split("/").pop() || "index.html"}, line ${(d.lineNumber ?? 0) + 1})` : "";
      errors.push(`${what.replace(/^Uncaught (\(in promise\) )?/, "")}${where}`);
    } else if (m.method === "Network.responseReceived") {
      const r = m.params?.response as { status?: number; url?: string } | undefined;
      if (r?.status === 404 && r.url && !r.url.endsWith("/favicon.ico")) errors.push(`It asks for "${decodeURI(r.url.split("/").pop() ?? r.url)}", which does not exist`);
    } else if (m.method === "Page.javascriptDialogOpening") {
      void send("Page.handleJavaScriptDialog", { accept: true }, session); // An alert would otherwise hold the page still.
    } else if (m.method === "Page.loadEventFired") loaded();
  });
  for (const domain of ["Page", "Runtime", "Network"]) await send(`${domain}.enable`, {}, session);
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 780, deviceScaleFactor: 1, mobile: true }, session);

  const give = late<"hung">(PAGE_MS, "hung");
  void send("Page.navigate", { url }, session);
  if ((await Promise.race([load, give])) === "hung") return { errors, blank: false, hung: true };
  await late(SETTLE_MS, undefined);
  const seen = await Promise.race([send("Runtime.evaluate", { expression: NOTHING_TO_SEE, returnByValue: true }, session), give]);
  if (seen === "hung") return { errors, blank: false, hung: true };
  if (seen.error) return undefined;
  const blank = (seen.result?.result as { value?: unknown } | undefined)?.value === true;
  const shot = await Promise.race([send("Page.captureScreenshot", { format: "webp", quality: 60 }, session), late<Message>(5000, {})]);
  const data = shot.result?.data;
  await send("Target.closeTarget", { targetId });
  return { errors, blank, hung: false, ...(typeof data === "string" ? { picture: Buffer.from(data, "base64") } : {}) };
}
