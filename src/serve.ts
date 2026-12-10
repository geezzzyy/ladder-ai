import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import type { SavedResult } from "./engine.js";
import { advance, Feeds, newTurn, settled, type FeedTurn } from "./feed.js";
import { checkName, OPENS_CHECK } from "./pagecheck.js";
import { findPicture, PICTURE_TYPES } from "./pictures.js";
import { sendPreview, type PreviewSource } from "./preview.js";
import type { ProjectConfig } from "./types.js";

/**
 * The web app's server: a small JSON API in front of the same commands the
 * editor panel uses, plus the static files of the app itself.
 *
 * Whoever can talk to this can start tasks and apply changes to projects on
 * this machine, so nothing but the pairing screen works without a session,
 * and a session is only given for the one-time code printed in the terminal.
 */
export interface ServeOptions {
  host: string;
  /** How to start the ladder command line (the program, then arguments that come first). */
  cli: { cmd: string; pre: string[] };
  /** Folder holding index.html, app.js, app.css and icon.svg. */
  webRoot: string;
  projects: () => Record<string, ProjectConfig>;
  results: (project: string) => SavedResult[];
  /** How many tasks may run at once; the rest wait in line. Left out: one. */
  jobs?: number;
  /** Where each project's conversation is kept. Left out: kept only while running. */
  feedsDir?: string;
  /** Where pictures wait to be chosen from. Left out: there are none. */
  picturesDir?: string;
  /** Where paired devices are remembered, so restarting the server does not sign every phone out. Left out: remembered only while running. */
  sessionFile?: string;
  /** Told the pairing code at start, and again whenever it is replaced. */
  onCode: (code: string) => void;
}

const STATIC: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/app.css": "app.css",
  "/icon.svg": "icon.svg",
  "/markdown.js": "markdown.js",
};
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml" };
const MAX_BODY = 100 * 1024;
const MAX_WRONG_CODES = 5;
const SESSION_DAYS = 30;
/** No look-alike characters, since the code is read off one screen and typed on another. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function newPairingCode(): string {
  return Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Names this server may be addressed by. Anything else is a page on another site trying to reach it. */
export function allowedHosts(host: string): Set<string> {
  const names = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (host !== "0.0.0.0" && host !== "::") { names.add(host.includes(":") ? `[${host}]` : host.toLowerCase()); return names; }
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) names.add(a.family === "IPv6" ? `[${a.address}]` : a.address);
  // The computer's own name, as a phone on the same network would type it.
  const own = hostname().toLowerCase();
  if (own) { names.add(own); names.add(own.endsWith(".local") ? own : `${own}.local`); }
  return names;
}

function hostName(header: string | undefined): string {
  if (header === undefined) return "";
  return (header.startsWith("[") ? header.slice(0, header.indexOf("]") + 1) : header.split(":")[0] ?? "").toLowerCase();
}

/** One message being worked on, or waiting its turn. `child` is set once it has started. */
interface Job {
  project: string;
  args: string[];
  turn: FeedTurn;
  child?: ChildProcess;
}

const MAX_PREVIEWS = 200;
const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The caller sent something unusable; distinct from the server itself failing. */
class BadRequest extends Error {}

export function createLadderServer(opts: ServeOptions): Server {
  let code = newPairingCode();
  let wrong = 0;
  /** Paired devices, by a hash of their token (so the file is no use to someone who reads it) and when each lapses. */
  const sessions = new Map<string, number>();
  const digest = (token: string): string => createHash("sha256").update(token).digest("hex");
  if (opts.sessionFile !== undefined && existsSync(opts.sessionFile)) {
    try {
      const kept = JSON.parse(readFileSync(opts.sessionFile, "utf8")) as Record<string, unknown>;
      for (const [k, until] of Object.entries(kept)) if (typeof until === "number" && until > Date.now()) sessions.set(k, until);
    } catch {
      // An unreadable file only means devices pair again.
    }
  }
  const keepSessions = (): void => {
    if (opts.sessionFile === undefined) return;
    try {
      writeFileSync(opts.sessionFile, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
    } catch (err) {
      process.stderr.write(`warning: could not remember paired devices (${err instanceof Error ? err.message : String(err)}); they will need the code again after a restart.\n`);
    }
  };
  // With "every address", the list is read afresh each time: a laptop changes address as it changes network.
  const everyAddress = opts.host === "0.0.0.0" || opts.host === "::";
  const fixedHosts = allowedHosts(opts.host);
  const hosts = (): Set<string> => (everyAddress ? allowedHosts(opts.host) : fixedHosts);
  opts.onCode(code);
  const feeds = new Feeds(opts.feedsDir);

  // One task per project at a time, and only so many at once: a model's work is heavy, and the machine is shared.
  const jobs = new Map<string, Job>();
  const waiting: Job[] = [];
  const limit = Math.max(1, Math.floor(opts.jobs ?? 1));
  const running = (): number => [...jobs.values()].filter((j) => j.child !== undefined).length;
  const placeInLine = (): void => { waiting.forEach((j, i) => { j.turn.stage = i === 0 ? "Next in line" : `Waiting in line: ${i} ahead of you`; }); };

  function begin(job: Job): void {
    const { turn, project: name } = job;
    turn.stage = "Starting";
    const child = spawn(opts.cli.cmd, [...opts.cli.pre, ...job.args], { stdio: ["ignore", "pipe", "pipe"] });
    job.child = child;
    let rest = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      const parts = (rest + chunk.toString("utf8")).split("\n");
      rest = parts.pop() ?? "";
      for (const line of parts) {
        try {
          const e = JSON.parse(line) as Record<string, unknown>;
          if (typeof e.type !== "string" || settled(turn)) continue;
          advance(turn, e, new Date(), typeof e.saved === "object" && e.saved !== null ? (publicResult(e.saved as SavedResult) as Record<string, unknown>) : undefined);
          if (settled(turn)) feeds.save(name);
        } catch {
          // A stray non-JSON line (a tool's warning) is not an event.
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2000); });
    const finish = (failure?: string): void => {
      if (jobs.get(name) !== job) return;
      // The process ended without saying how: say so, so the app is not left waiting.
      if (!settled(turn)) { advance(turn, { type: "error", message: failure ?? (stderr.trim().split("\n").pop() || "The run ended unexpectedly.") }, new Date()); feeds.save(name); }
      jobs.delete(name);
      const next = waiting.shift();
      if (next) begin(next);
      placeInLine();
    };
    child.on("error", (err) => finish(err.message));
    child.on("close", () => finish());
  }

  /**
   * Addresses handed out for previews. A previewed page has no session (see
   * preview.ts), so knowing its address is what lets it be fetched: the
   * address is as hard to guess as a password, and is only told to a paired device.
   */
  const previews = new Map<string, { project: string; run: string | undefined }>();
  const previewToken = (name: string, runId: string | undefined): string => {
    for (const [t, p] of previews) if (p.project === name && p.run === runId) return t;
    if (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value ?? "");
    const token = randomBytes(24).toString("hex");
    previews.set(token, { project: name, run: runId });
    return token;
  };
  /** What a preview shows: the project as it is, or with a proposed change laid over it. */
  const previewSource = (name: string, runId: string | undefined): PreviewSource | undefined => {
    const found = project(name);
    if (!found || !found[1].verify.includes(OPENS_CHECK)) return undefined;
    if (runId === undefined) return { root: found[1].path };
    const result = opts.results(name).find((r) => r.runId === runId);
    return result ? { root: found[1].path, proposal: { dir: result.afterDir, deleted: result.files.filter((f) => f.status === "deleted").map((f) => f.path) } } : undefined;
  };

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };

  const session = (req: IncomingMessage): string | undefined => {
    const cookie = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith("ladder_session="));
    const token = cookie?.slice("ladder_session=".length);
    if (token === undefined) return undefined;
    const until = sessions.get(digest(token));
    if (until === undefined) return undefined;
    if (until <= Date.now()) { sessions.delete(digest(token)); keepSessions(); return undefined; }
    return token;
  };

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new BadRequest("That message is too large.")); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
          if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
          resolve(v as Record<string, unknown>);
        } catch {
          reject(new BadRequest("That request could not be read."));
        }
      });
      req.on("error", reject);
    });

  /** Runs a ladder command that answers with one JSON object on its last line. */
  const cliJson = (args: string[], timeoutMs = 120_000): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      execFile(opts.cli.cmd, [...opts.cli.pre, ...args], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        try {
          const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "") as Record<string, unknown>;
          if (parsed.type === "error") reject(new Error(String(parsed.message)));
          else resolve(parsed);
        } catch {
          reject(new Error(stderr.trim().split("\n").pop() || (err ? err.message : "ladder gave no answer")));
        }
      });
    });

  const project = (name: unknown): [string, ProjectConfig] | undefined => {
    if (typeof name !== "string" || !NAME.test(name)) return undefined;
    const p = opts.projects()[name];
    return p ? [name, p] : undefined;
  };

  /** A saved result with the machine's folder layout left out: the browser has no use for it. */
  const publicResult = (r: SavedResult): object => ({ runId: r.runId, project: r.project, task: r.task, model: r.model, costUsd: r.costUsd, seconds: r.seconds, at: r.at, files: r.files, alteredTests: r.alteredTests, alteredCheckConfig: r.alteredCheckConfig, applied: r.applied, prUrl: r.prUrl ?? null, checkedBy: r.checkedBy ?? "tests", hasPicture: r.picturePath !== undefined, summary: r.summary ?? "", blanks: r.blanks ?? [] });
  const publicProject = (name: string, p: ProjectConfig): object => ({ name, allowFree: p.allowFree, verify: p.verify.map(checkName), preview: p.verify.includes(OPENS_CHECK), managed: p.managed === true });

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = `${req.method ?? "GET"} ${url.pathname}`;

    if (route === "GET /api/me") return send(res, 200, { paired: session(req) !== undefined });
    if (route === "POST /api/pair") {
      const body = await readJson(req);
      const given = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
      if (!sameText(given, code)) {
        wrong += 1;
        // A code that can be guessed at forever is not a secret: after a few misses it is replaced.
        if (wrong >= MAX_WRONG_CODES) { code = newPairingCode(); wrong = 0; opts.onCode(code); }
        return send(res, 401, { error: "That code is not right. Check the terminal where ladder is running." });
      }
      // One code, one device: the next device needs the new code from the terminal.
      code = newPairingCode();
      wrong = 0;
      opts.onCode(code);
      const token = randomBytes(32).toString("base64url");
      sessions.set(digest(token), Date.now() + SESSION_DAYS * 86_400_000);
      keepSessions();
      return send(res, 200, { paired: true }, { "Set-Cookie": `ladder_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}` });
    }

    if (route === "POST /api/unpair") {
      const token = session(req);
      if (token !== undefined) { sessions.delete(digest(token)); keepSessions(); }
      return send(res, 200, { paired: false }, { "Set-Cookie": "ladder_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
    }
    if (session(req) === undefined) return send(res, 401, { error: "Not connected. Enter the code from the terminal." });

    if (route === "GET /api/projects") {
      return send(res, 200, { projects: Object.entries(opts.projects()).map(([name, p]) => publicProject(name, p)) });
    }
    if (route === "GET /api/status") {
      const found = project(url.searchParams.get("project"));
      if (!found) return send(res, 404, { error: "No such project." });
      const status = await cliJson(["status", "--json", "--path", found[1].path]);
      const pending = Array.isArray(status.pending) ? (status.pending as SavedResult[]).map(publicResult) : [];
      const proj = publicProject(found[0], found[1]);
      return send(res, 200, { ...status, project: proj, pending, busy: false });
    }
    if (route === "GET /api/feed") {
      const found = project(url.searchParams.get("project"));
      if (!found) return send(res, 404, { error: "No such project." });
      const saved = new Map(opts.results(found[0]).map((r) => [r.runId, r]));
      // What became of each change is looked up now, not remembered: it may have been applied or undone from a terminal.
      const turns = feeds.turns(found[0]).slice(-60).map((t) => {
        const id = typeof t.result?.runId === "string" ? t.result.runId : undefined;
        const now = id !== undefined ? saved.get(id) : undefined;
        return id === undefined ? t : { ...t, result: { ...t.result, state: now ? (now.applied ? "kept" : "waiting") : "gone" } };
      });
      return send(res, 200, { turns, busy: false, working: jobs.has(found[0]) });
    }
    if (route === "GET /api/versions") {
      const found = project(url.searchParams.get("project"));
      if (!found || found[1].managed !== true) return send(res, 404, { error: "This project has no versions here." });
      return send(res, 200, { versions: (await cliJson(["versions", "--json", found[0]])).versions });
    }
    if (route === "GET /api/diff") {
      const found = project(url.searchParams.get("project"));
      const result = found ? opts.results(found[0]).find((r) => r.runId === url.searchParams.get("run")) : undefined;
      if (!result || !existsSync(result.patchPath)) return send(res, 404, { error: "That change is no longer saved." });
      return send(res, 200, { patch: readFileSync(result.patchPath, "utf8").slice(0, 2 * 1024 * 1024) });
    }
    if (route === "GET /api/preview") {
      const found = project(url.searchParams.get("project"));
      const runId = url.searchParams.get("run") ?? undefined;
      if (!found || previewSource(found[0], runId) === undefined) return send(res, 404, { error: "There is nothing to show for that." });
      return send(res, 200, { path: `/preview/${previewToken(found[0], runId)}/` });
    }
    if (route === "GET /api/picture") {
      const found = project(url.searchParams.get("project"));
      const result = found ? opts.results(found[0]).find((r) => r.runId === url.searchParams.get("run")) : undefined;
      if (result?.picturePath === undefined || !existsSync(result.picturePath)) return send(res, 404, { error: "There is no picture of that." });
      // A change never changes once made, so its picture is fetched once: it may be on someone's paid-for megabytes.
      res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff" });
      res.end(readFileSync(result.picturePath));
      return;
    }

    if (route === "GET /api/option") {
      const found = project(url.searchParams.get("project"));
      const option = found && opts.picturesDir !== undefined ? findPicture(opts.picturesDir, found[0], url.searchParams.get("id") ?? "", Number(url.searchParams.get("n"))) : undefined;
      if (!option) return send(res, 404, { error: "That picture is no longer saved." });
      // Shown only as a picture, but anyone can open its address, and a drawing is a kind of page: so it may do nothing at all.
      res.writeHead(200, { "Content-Type": PICTURE_TYPES[option.ext], "Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" });
      res.end(readFileSync(option.path));
      return;
    }

    if (req.method !== "POST") return send(res, 404, { error: "Not found." });
    const body = await readJson(req);
    const found = project(body.project);
    if (route === "POST /api/stop") {
      const job = typeof body.project === "string" ? jobs.get(body.project) : undefined;
      if (job?.child) job.child.kill("SIGINT");
      else if (job) {
        // Still in line: nothing was started, so there is nothing to wait for.
        waiting.splice(waiting.indexOf(job), 1);
        advance(job.turn, { type: "result", passed: false, interrupted: true }, new Date());
        jobs.delete(job.project);
        feeds.save(job.project);
        placeInLine();
      }
      return send(res, 200, { ok: true });
    }
    if (route === "POST /api/new") {
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length === 0 || title.length > 80 || title.startsWith("-")) return send(res, 400, { error: "Give the project a name (up to 80 characters)." });
      const made = await cliJson(["new", "--json", title, ...(body.allowFree === true ? ["--allow-free"] : [])]);
      return send(res, 200, { name: made.name });
    }
    if (!found) return send(res, 404, { error: "No such project." });

    if (route === "POST /api/run") {
      if (jobs.has(found[0])) return send(res, 409, { error: "This project is already being worked on. Wait for it or stop it first." });
      const mode = body.mode === "ask" || body.mode === "plan" || body.mode === "picture" ? body.mode : "run";
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (task.length === 0 || task.length > 20_000) return send(res, 400, { error: "Write what you want done (up to 20,000 characters)." });
      // One conversation per project, the same from every device.
      const thread = `web-${found[0]}`.slice(0, 64);
      const startTier = typeof body.startTier === "string" && NAME.test(body.startTier) ? body.startTier : undefined;
      // Arguments are passed as a list, never through a shell, and options sit where the task text cannot be mistaken for one.
      const args = [mode, "--json", ...(mode !== "picture" ? ["--thread", thread] : []), ...(mode === "run" && startTier !== undefined ? ["--start", startTier] : []), found[0], task, ...(mode === "run" && body.failingOk === true ? ["--failing-ok"] : []), ...(mode === "picture" && body.photo === true ? ["--photo"] : [])];
      const turn = newTurn(randomBytes(8).toString("hex"), mode, mode === "picture" && body.photo === true, task, new Date());
      const job: Job = { project: found[0], args, turn };
      jobs.set(found[0], job);
      feeds.add(found[0], turn);
      if (running() < limit) begin(job);
      else { waiting.push(job); placeInLine(); }
      return send(res, 200, { id: turn.id });
    }

    if (route === "POST /api/use-picture") {
      const id = typeof body.id === "string" && NAME.test(body.id) ? body.id : undefined;
      if (id === undefined || typeof body.n !== "number" || !Number.isInteger(body.n) || body.n < 1) return send(res, 400, { error: "Which picture?" });
      const used = await cliJson(["use-picture", "--json", found[0], "--id", id, "--pick", String(body.n)]);
      const turn = feeds.turns(found[0]).find((t) => t.pictures?.id === id);
      if (turn?.pictures && typeof used.path === "string") { turn.pictures.used[String(body.n)] = used.path; feeds.save(found[0]); }
      return send(res, 200, { path: used.path });
    }

    if (route === "POST /api/back") {
      const version = typeof body.version === "string" && /^[0-9a-f]{7,40}$/.test(body.version) ? body.version : undefined;
      if (version === undefined || found[1].managed !== true) return send(res, 400, { error: "Which version?" });
      if (jobs.has(found[0])) return send(res, 409, { error: "Wait for the current task to finish first." });
      return send(res, 200, await cliJson(["back", "--json", found[0], "--to", version]));
    }

    const runId = typeof body.run === "string" && NAME.test(body.run) ? body.run : undefined;
    if (runId === undefined) return send(res, 400, { error: "Which change?" });
    const action = { "POST /api/apply": "apply", "POST /api/discard": "discard", "POST /api/undo": "undo" }[route];
    if (action === undefined) return send(res, 404, { error: "Not found." });
    return send(res, 200, await cliJson([action, "--json", found[0], "--run", runId]));
  }

  const server = createServer((req, res) => {
    // Anyone who can reach the port chooses this text, so a malformed one must not bring the server down.
    if (!URL.canParse(req.url ?? "/", "http://localhost")) { send(res, 400, { error: "Bad request." }); return; }
    const url = new URL(req.url ?? "/", "http://localhost");
    // A request naming a host this server does not answer to comes from a hostile page (DNS rebinding).
    if (!hosts().has(hostName(req.headers.host))) { send(res, 403, { error: "Unknown host." }); return; }
    // Changes must come from the app's own pages, as JSON: a form on another site can send neither.
    if (req.method === "POST") {
      const origin = req.headers.origin;
      // "null" and other unparseable origins (sandboxed frames, file pages) are refused, not crashed on.
      // Port included: another program on this computer (a site under development, say) is a different origin.
      const sameOrigin = origin === undefined || (URL.canParse(origin) && new URL(origin).host.toLowerCase() === (req.headers.host ?? "").toLowerCase());
      if (!sameOrigin || !(req.headers["content-type"] ?? "").startsWith("application/json")) { send(res, 403, { error: "Refused." }); return; }
    }

    if (url.pathname.startsWith("/api/")) {
      api(req, res, url).catch((err: unknown) => {
        if (!res.headersSent) send(res, err instanceof BadRequest ? 400 : 500, { error: err instanceof Error ? err.message : String(err) });
      });
      return;
    }
    const asked = /^\/preview\/([0-9a-f]{48})\/(.*)$/.exec(url.pathname);
    if (asked) {
      const shown = previews.get(asked[1] ?? "");
      const source = shown ? previewSource(shown.project, shown.run) : undefined;
      const here = req.headers.host ?? "";
      // The host name has been checked above; this makes sure nothing but a name and a port goes into the page's policy.
      if (!source || !/^[\w.[\]:-]+$/.test(here)) { send(res, 404, { error: "That preview is no longer available. Open it again." }); return; }
      sendPreview(req, res, source, asked[2] ?? "", `http://${here}/preview/${asked[1] ?? ""}/`, `http://${here}`);
      return;
    }
    const file = STATIC[url.pathname];
    if (req.method !== "GET" || file === undefined) { send(res, 404, { error: "Not found." }); return; }
    let content: Buffer;
    try {
      content = readFileSync(join(opts.webRoot, file));
    } catch {
      send(res, 500, { error: "The web app's files are missing from this installation. Reinstall ladder." });
      return;
    }
    res.writeHead(200, {
      "Content-Type": TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(content);
  });
  // Stopping the server stops the task it started; left alone it would go on spending with nothing showing it.
  server.on("close", () => { for (const job of jobs.values()) job.child?.kill("SIGINT"); });
  return server;
}
