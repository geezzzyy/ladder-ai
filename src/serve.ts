import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { Accounts, cleanEmail, TooSoon, type Account } from "./accounts.js";
import type { SavedResult } from "./engine.js";
import { advance, Feeds, newTurn, settled, type FeedTurn } from "./feed.js";
import { checkName, OPENS_CHECK } from "./pagecheck.js";
import type { Rail } from "./rails.js";
import { chargedIn, placeOf, PLACES, UNITS_PER_MAJOR, UNITS_PER_PAYABLE } from "./places.js";
import { cleanPhoto, findPicture, keepPictures, MAX_OWN_PHOTO, PICTURE_TYPES } from "./pictures.js";
import { sendPreview, type PreviewSource } from "./preview.js";
import { CHAT } from "./starter.js";
import { RUN_INPUT_CHARS, RUN_SECONDS } from "./exec.js";
import { isProgramKind, PROGRAMS } from "./kinds.js";
import { isSecretFile } from "./workspace.js";
import { currentVersion, filesAt, MAX_DOWNLOAD_BYTES, readBlob, REPORT_REASONS, sendSite, siteNameProblem, SiteProblem, writeZip, type Site, type Sites } from "./sites.js";
import type { AttemptRecord, ProjectConfig } from "./types.js";

/**
 * The web app's server: a small JSON API in front of the same commands the
 * editor panel uses, plus the static files of the app itself.
 *
 * Whoever can talk to this can start tasks and apply changes to projects on
 * this machine, so nothing but the pairing screen works without a session,
 * and a session is only given for the one-time code printed in the terminal.
 */
/** One person's projects and records. On your own computer there is one; run for other people, one each. */
export interface Space {
  projects: () => Record<string, ProjectConfig>;
  results: (project: string) => SavedResult[];
  /** Where each project's conversation is kept. Left out: kept only while running. */
  feedsDir?: string;
  /** Where pictures wait to be chosen from. Left out: there are none. */
  picturesDir?: string;
  /** Added to the environment of every ladder command run for this space (which folder is theirs). */
  env?: Record<string, string>;
  /** Everything this space has spent, oldest first. Needed only where people are charged. */
  spending?: () => AttemptRecord[];
}

/** Running ladder for other people: each signs in with their email address and has a space of their own. */
export interface AccountsOptions {
  store: Accounts;
  /** Sends a sign-in code to its address. */
  sendCode: (email: string, code: string) => Promise<void>;
  space: (accountId: string) => Space;
  /** What a person is charged, in kobo, for each dollar their work costs: the exchange rate and the margin together. */
  koboPerUsd: number;
  /**
   * Set to charge people outside Nigeria in US dollars: what a dollar of model cost is charged as, in dollar
   * units (the margin is in it), and the amounts offered to buy, in the same units. Left out: everyone is charged in naira.
   */
  usd?: { unitsPerUsd: number; amountsUnits: number[] };
  /** How many of a currency one US dollar is today, for showing dollar prices in a person's own money. Never used to charge. */
  showRate?: (currency: string) => number | undefined;
  /** Called when the server stops, to end anything kept running for it. */
  stop?: () => void;
  /** The address people reach this at (https://…), when it sits behind a proxy that adds the encryption. */
  publicUrl?: string;
  /** Where the terms of use and privacy policy can be read (https addresses), for the sign-in screen. */
  links?: { terms?: string; privacy?: string };
  /** Removes everything in a person's space from this machine, for good. Throws if it could not. */
  erase: (accountId: string) => void;
  /** Set to let people add money: how payments are taken, and the amounts offered, in kobo. */
  payments?: Rail & { amountsKobo: number[] };
  /**
   * A second company that takes payments, for people outside the countries the first one is used for.
   * It charges dollars, so it does nothing unless `usd` is set too. Its smallest amount is usually larger,
   * because such companies take a fixed fee from every payment.
   */
  otherPayments?: { rail: Rail; amountsUnits: number[]; firstRailCountries: readonly string[] };
  /** Set to let people publish: each site is served at its own name under `domain`, which must not be the app's own. */
  sites?: {
    store: Sites;
    domain: string;
    /** Whether search engines may list published sites. */
    indexed: boolean;
    /** Reports older than this many days are deleted. Left out: a year. */
    keepReportsDays?: number;
    /** Tells the operator about a report. Left out: reports are only kept, to be read with "ladder reports". */
    tell?: (subject: string, text: string) => Promise<void>;
  };
}

export interface ServeOptions extends Space {
  host: string;
  /** How to start the ladder command line (the program, then arguments that come first). */
  cli: { cmd: string; pre: string[] };
  /** Folder holding index.html, app.js, app.css and icon.svg. */
  webRoot: string;
  /** Set to run for other people. Left out: one space, reached with the pairing code from the terminal. */
  accounts?: AccountsOptions;
  /** How many tasks may run at once; the rest wait in line. Left out: one. */
  jobs?: number;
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
  /** Whose it is, and the name it is filed under: the same project name in two spaces is two projects. */
  who: Who;
  key: string;
  project: string;
  args: string[];
  turn: FeedTurn;
  child?: ChildProcess;
}

/** Whoever a request comes from, once that is known. `id` is "" for the one space of a personal ladder. */
interface Who { id: string; space: Space; account?: Account; token: string }

const MAX_PREVIEWS = 200;
/** Each project can hold as much as one job may write, so a person's projects are counted. */
const MAX_PROJECTS_EACH = 12;
/** How often one person may run a program in an hour. A run costs no model money, but it does take this machine's time. */
const MAX_EXECS_PER_HOUR = 120;
const MAX_FILES_LISTED = 300;
const MAX_FILE_SHOWN = 200 * 1024;
/** A project is a page or two: this many pictures of its own is plenty, and keeps one person from filling the disk. */
const MAX_PICTURES_EACH = 30;
const MAX_ATTACHED = 6;
const PICTURE_PATH = /^pictures\/[a-z0-9][a-z0-9-]{0,80}\.(?:jpg|webp|png|svg)$/;
const SIGN_INS_PER_HOUR = 12;
const REPORTS_PER_HOUR = 5;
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
  const accounts = opts.accounts;
  const publicUrl = accounts?.publicUrl !== undefined ? new URL(accounts.publicUrl) : undefined;
  if (accounts === undefined) opts.onCode(code);
  const feedsBy = new Map<string, Feeds>();
  const feedsOf = (who: Who): Feeds => {
    let f = feedsBy.get(who.id);
    if (f === undefined) { f = new Feeds(who.space.feedsDir); feedsBy.set(who.id, f); }
    return f;
  };
  const spaces = new Map<string, Space>();
  const spaceOf = (id: string): Space => {
    let sp = spaces.get(id);
    if (sp === undefined && accounts !== undefined) { sp = accounts.space(id); spaces.set(id, sp); }
    return sp ?? opts;
  };
  const sitesOn = accounts?.sites;
  /** Things to stop when the server stops. */
  const closing: (() => void)[] = [];
  /** A site's own address. Behind the proxy that is https on the usual port; tried out on one computer, it is this server's port. */
  const siteOrigin = (name: string, req: IncomingMessage): string => `${publicUrl !== undefined ? "https" : "http"}://${name}.${sitesOn?.domain ?? ""}${publicUrl !== undefined ? "" : `:${req.socket.localPort ?? ""}`}`;
  /** What the owner is shown about their site. `current` is the project's version now: publishing again is only offered when it differs. */
  const publicSite = (site: Site, req: IncomingMessage, current: string | undefined): object => ({ name: site.name, url: siteOrigin(site.name, req), updatedAt: site.updatedAt, upToDate: current === site.version, ...(site.takenDown !== undefined ? { takenDown: site.takenDown } : {}) });
  /** Reports made from each address in the last hour, and when the operator was last written to about each site. */
  const reportAsks = new Map<string, number[]>();
  const toldAbout = new Map<string, number>();
  /** People whose download is being put together: one each at a time, since each is read into memory file by file. */
  const downloading = new Set<string>();

  if (sitesOn !== undefined) {
    const tidy = (): void => { try { sitesOn.store.dropOldReports(sitesOn.keepReportsDays ?? 365); } catch { /* Tried again tomorrow. */ } };
    tidy();
    const daily = setInterval(tidy, 86_400_000);
    daily.unref();
    closing.push(() => clearInterval(daily));
  }

  /** Sign-in codes asked for from each address in the last hour: one computer must not be able to send mail to thousands. */
  const codeAsks = new Map<string, number[]>();
  /** What a dollar of model cost is charged as, in the units of the currency this person is charged in. */
  const perUsd = (account: Account | undefined): number => (account?.currency === "USD" && accounts?.usd !== undefined ? accounts.usd.unitsPerUsd : (accounts?.koboPerUsd ?? 0));
  const kobo = (usd: number, account: Account | undefined): number => Math.ceil(usd * perUsd(account));
  /** The amounts this person can buy, in their units. */
  /** Which company takes this person's payments: the second one for those outside the first one's countries, when there is a second. */
  const railOf = (account: Account): Rail | undefined => {
    const other = accounts?.usd !== undefined ? accounts.otherPayments : undefined;
    return other !== undefined && account.currency === "USD" && account.country !== undefined && !other.firstRailCountries.includes(account.country) ? other.rail : accounts?.payments;
  };
  const railNamed = (name: string): Rail | undefined => [accounts?.payments, accounts?.otherPayments?.rail].find((r) => r !== undefined && r.name === name);
  const packs = (account: Account): number[] => {
    const rail = railOf(account);
    if (rail === undefined || accounts === undefined) return [];
    if (rail === accounts.otherPayments?.rail) return accounts.otherPayments.amountsUnits;
    return account.currency === "USD" ? (accounts.usd?.amountsUnits ?? []) : (accounts.payments?.amountsKobo ?? []);
  };
  /** Their own country's money, and how much of it one unit of what they are charged in is: for showing only. */
  const shown = (account: Account): object => {
    const local = placeOf(account.country)?.currency;
    const rate = local !== undefined && account.currency === "USD" && local !== "USD" ? accounts?.showRate?.(local) : undefined;
    return rate !== undefined ? { show: { code: local, perMajor: rate } } : {};
  };

  /** Takes from the person whatever their space has spent since they were last charged. */
  const settle = (who: Who): void => {
    if (accounts === undefined || who.account === undefined || who.space.spending === undefined) return;
    try {
      const records = who.space.spending();
      const fresh = records.slice(accounts.store.chargedLines(who.id));
      if (fresh.length === 0) return;
      accounts.store.charge(who.id, kobo(fresh.reduce((sum, r) => sum + r.costUsd, 0), who.account), records.length, fresh[fresh.length - 1]?.project ?? "");
    } catch (err) {
      // Never silently: work that is not charged for is the service's money.
      process.stderr.write(`warning: could not charge account ${who.id} (${err instanceof Error ? err.message : String(err)}); it will be tried again after their next task.\n`);
    }
  };

  // One task per project at a time, and only so many at once: a model's work is heavy, and the machine is shared.
  const jobs = new Map<string, Job>();
  const waiting: Job[] = [];
  const limit = Math.max(1, Math.floor(opts.jobs ?? 1));
  const running = (): number => [...jobs.values()].filter((j) => j.child !== undefined).length;
  const placeInLine = (): void => { waiting.forEach((j, i) => { j.turn.stage = i === 0 ? "Next in line" : `Waiting in line: ${i} ahead of you`; }); };

  function begin(job: Job): void {
    const { turn, project: name, who } = job;
    const feeds = feedsOf(who);
    turn.stage = "Starting";
    // The budget is what the person has left when the task starts. With nothing left, only models that cost nothing are tried.
    const left = accounts !== undefined && who.account !== undefined ? accounts.store.allowance(who.id) : undefined;
    const cap = left !== undefined && accounts !== undefined ? { LADDER_TASK_CAP_USD: ((left.freeKobo + left.balanceKobo) / perUsd(who.account)).toFixed(6) } : {};
    const child = spawn(opts.cli.cmd, [...opts.cli.pre, ...job.args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...who.space.env, ...cap } });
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
      if (jobs.get(job.key) !== job) return;
      // The process ended without saying how: say so, so the app is not left waiting.
      if (!settled(turn)) { advance(turn, { type: "error", message: failure ?? (stderr.trim().split("\n").pop() || "The run ended unexpectedly.") }, new Date()); feeds.save(name); }
      jobs.delete(job.key);
      settle(who);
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
  /** Who is running a program now, and when each person last did. */
  const executing = new Set<string>();
  const executed = new Map<string, number[]>();
  const previews = new Map<string, { owner: string; project: string; run: string | undefined }>();
  const previewToken = (who: Who, name: string, runId: string | undefined): string => {
    for (const [t, p] of previews) if (p.owner === who.id && p.project === name && p.run === runId) return t;
    if (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value ?? "");
    const token = randomBytes(24).toString("hex");
    previews.set(token, { owner: who.id, project: name, run: runId });
    return token;
  };
  /** What a preview shows: the project as it is, or with a proposed change laid over it. */
  const previewSource = (space: Space, name: string, runId: string | undefined): PreviewSource | undefined => {
    const found = project(space, name);
    if (!found || !found[1].verify.includes(OPENS_CHECK)) return undefined;
    if (runId === undefined) return { root: found[1].path };
    const result = space.results(name).find((r) => r.runId === runId);
    return result ? { root: found[1].path, proposal: { dir: result.afterDir, deleted: result.files.filter((f) => f.status === "deleted").map((f) => f.path) } } : undefined;
  };

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };

  /** Who is asking, or undefined if nobody this server knows. */
  const session = (req: IncomingMessage): Who | undefined => {
    const cookie = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith("ladder_session="));
    const token = cookie?.slice("ladder_session=".length);
    if (token === undefined) return undefined;
    if (accounts !== undefined) {
      const account = accounts.store.bySession(token);
      return account && { id: account.id, space: spaceOf(account.id), account, token };
    }
    const until = sessions.get(digest(token));
    if (until === undefined) return undefined;
    if (until <= Date.now()) { sessions.delete(digest(token)); keepSessions(); return undefined; }
    return { id: "", space: opts, token };
  };
  // Behind a proxy every request arrives from the proxy; it passes the real address on in this header.
  const caller = (req: IncomingMessage): string => (publicUrl !== undefined ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim() : undefined) || req.socket.remoteAddress || "";
  const cookieFor = (token: string, seconds: number): string => `ladder_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}${publicUrl?.protocol === "https:" ? "; Secure" : ""}`;

  const readRaw = (req: IncomingMessage, most = MAX_BODY, tooLarge = "That message is too large."): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > most) { reject(new BadRequest(tooLarge)); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const raw = await readRaw(req);
    try {
      const v = JSON.parse(raw.toString("utf8") || "{}") as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
      return v as Record<string, unknown>;
    } catch {
      throw new BadRequest("That request could not be read.");
    }
  };

  /** Runs a ladder command that answers with one JSON object on its last line. */
  const cliJson = (space: Space, args: string[], timeoutMs = 120_000, extraEnv: Record<string, string> = {}): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      execFile(opts.cli.cmd, [...opts.cli.pre, ...args], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", env: { ...process.env, ...space.env, ...extraEnv } }, (err, stdout, stderr) => {
        try {
          const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "") as Record<string, unknown>;
          if (parsed.type === "error") reject(new Error(String(parsed.message)));
          else resolve(parsed);
        } catch {
          reject(new Error(stderr.trim().split("\n").pop() || (err ? err.message : "ladder gave no answer")));
        }
      });
    });

  const project = (space: Space, name: unknown): [string, ProjectConfig] | undefined => {
    if (typeof name !== "string" || !NAME.test(name)) return undefined;
    const p = space.projects()[name];
    return p ? [name, p] : undefined;
  };

  /** A saved result with the machine's folder layout left out: the browser has no use for it. */
  const publicResult = (r: SavedResult): object => ({ runId: r.runId, project: r.project, task: r.task, model: r.model, costUsd: r.costUsd, seconds: r.seconds, at: r.at, files: r.files, alteredTests: r.alteredTests, alteredCheckConfig: r.alteredCheckConfig, applied: r.applied, prUrl: r.prUrl ?? null, checkedBy: r.checkedBy ?? "tests", hasPicture: r.picturePath !== undefined, summary: r.summary ?? "", blanks: r.blanks ?? [] });
  const publicProject = (name: string, p: ProjectConfig): object => ({ name, title: p.title ?? name, allowFree: p.allowFree, verify: p.verify.map(checkName), preview: p.verify.includes(OPENS_CHECK), managed: p.managed === true, ...(p.kind !== undefined && p.managed === true ? { program: PROGRAMS[p.kind].label, entry: PROGRAMS[p.kind].entry } : {}) });

  /** What the person is shown about money they asked to have back: a request that is waiting, or what became of the last one. */
  const refundNews = (id: string): object => {
    if (accounts === undefined) return {};
    const waiting = accounts.store.refundAsked(id);
    if (waiting !== undefined) return { refund: { waitingKobo: waiting.kobo, askedAt: waiting.askedAt } };
    const last = accounts.store.lastRefund(id);
    return last !== undefined ? { refund: { outcome: last.outcome, sentKobo: last.sentKobo, note: last.note ?? "" } } : {};
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = `${req.method ?? "GET"} ${url.pathname}`;

    if (route === "GET /api/me") {
      const me = session(req);
      if (accounts === undefined) return send(res, 200, { paired: me !== undefined });
      // What each person has left is in the currency they are charged in. Someone who has not yet said where they are is asked once.
      return send(res, 200, { paired: me !== undefined, accounts: true, ...(accounts.links !== undefined ? { links: accounts.links } : {}), ...(sitesOn !== undefined && me !== undefined ? { sites: sitesOn.domain } : {}), ...(me?.account ? { email: me.account.email, ...accounts.store.allowance(me.id), koboPerUsd: perUsd(me.account), ...(accounts.usd !== undefined ? { currency: me.account.currency, unitsPerMajor: UNITS_PER_MAJOR[me.account.currency], country: me.account.country ?? null, ...shown(me.account) } : {}), ...(accounts.payments !== undefined ? { topUps: packs(me.account) } : {}), ...refundNews(me.id) } : {}) });
    }
    if (accounts !== undefined && route === "POST /api/signin/start") {
      const email = cleanEmail((await readJson(req)).email);
      if (email === undefined) return send(res, 400, { error: "That does not look like an email address." });
      const from = caller(req);
      const recent = (codeAsks.get(from) ?? []).filter((t) => t > Date.now() - 3_600_000);
      if (recent.length >= SIGN_INS_PER_HOUR) return send(res, 429, { error: "Too many codes have been asked for from here. Try again in an hour." });
      codeAsks.set(from, [...recent, Date.now()]);
      if (codeAsks.size > 10_000) for (const [k, v] of codeAsks) if (v.every((t) => t <= Date.now() - 3_600_000)) codeAsks.delete(k);
      let made: string;
      try {
        made = accounts.store.newCode(email);
      } catch (err) {
        if (err instanceof TooSoon) return send(res, 429, { error: err.message });
        throw err;
      }
      try {
        await accounts.sendCode(email, made);
      } catch (err) {
        process.stderr.write(`warning: could not send a sign-in code (${err instanceof Error ? err.message : String(err)})\n`);
        return send(res, 502, { error: "The code could not be sent just now. Try again in a minute." });
      }
      return send(res, 200, { sent: true });
    }
    if (accounts !== undefined && route === "POST /api/signin/finish") {
      const body = await readJson(req);
      const email = cleanEmail(body.email);
      const signed = email !== undefined && typeof body.code === "string" && body.code.length <= 12 ? accounts.store.signIn(email, body.code) : undefined;
      // The same answer whatever was wrong, so nothing is learned about which addresses have accounts.
      if (!signed) return send(res, 401, { error: "That code is not right, or it has run out. Ask for a new one." });
      return send(res, 200, { paired: true }, { "Set-Cookie": cookieFor(signed.token, SESSION_DAYS * 86400) });
    }
    if (accounts !== undefined && route === "POST /api/pair") return send(res, 404, { error: "Not found." });
    if (sitesOn !== undefined && route === "GET /api/site/known") {
      // Asked by the https proxy before it gets a certificate for a name: only for sites that exist, or anyone could make it fetch thousands.
      const asked = (url.searchParams.get("domain") ?? "").toLowerCase();
      const name = asked.endsWith(`.${sitesOn.domain}`) ? asked.slice(0, -sitesOn.domain.length - 1) : "";
      return send(res, siteNameProblem(name) === undefined && sitesOn.store.byName(name) !== undefined ? 200 : 404, {});
    }
    // Each payment company tells this server of payments at an address of its own. Paystack's keeps the one it has always had.
    const noticeFrom = route === "POST /api/paystack/notice" ? "paystack" : /^POST \/api\/pay\/([a-z]{2,20})\/notice$/.exec(route)?.[1];
    const teller = noticeFrom !== undefined ? railNamed(noticeFrom) : undefined;
    if (accounts !== undefined && teller !== undefined) {
      // No session: this is their server telling ours. Its signature over the exact bytes is what proves it.
      const raw = await readRaw(req);
      if (!teller.signed(raw, req.headers)) return send(res, 401, { error: "Not signed." });
      const notice = teller.paid(raw);
      // A company's word counts only for payments started with that company.
      if (notice !== undefined && accounts.store.confirmPayment(notice.reference, notice.kobo, notice.currency, teller.name) === 0 && accounts.store.payment(notice.reference)?.added === false) {
        process.stderr.write(`warning: ${teller.name} reported payment ${notice.reference} as ${notice.kobo} ${notice.currency}, which is not what was asked for; nothing was added.\n`);
      }
      // Always thanked, or the same notice is sent again for days.
      return send(res, 200, { ok: true });
    }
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
      return send(res, 200, { paired: true }, { "Set-Cookie": cookieFor(token, SESSION_DAYS * 86400) });
    }

    if (route === "POST /api/unpair") {
      const me = session(req);
      if (me !== undefined && accounts !== undefined) accounts.store.signOut(me.token);
      else if (me !== undefined) { sessions.delete(digest(me.token)); keepSessions(); }
      return send(res, 200, { paired: false }, { "Set-Cookie": cookieFor("", 0) });
    }
    const who = session(req);
    if (who === undefined) return send(res, 401, { error: accounts !== undefined ? "Not signed in." : "Not connected. Enter the code from the terminal." });
    // From here on, everything is looked up in the asker's own space: another person's project does not exist for them.
    const space = who.space;
    const feeds = feedsOf(who);
    const keyOf = (name: string): string => `${who.id}/${name}`;

    if (accounts !== undefined && accounts.payments !== undefined && route === "POST /api/topup") {
      const amount = (await readJson(req)).kobo;
      const pay = who.account !== undefined ? railOf(who.account) : undefined;
      if (who.account === undefined || pay === undefined || typeof amount !== "number" || !packs(who.account).includes(amount)) return send(res, 400, { error: "Choose one of the amounts offered." });
      let ref: string;
      try {
        ref = accounts.store.startPayment(who.id, amount, pay.name);
      } catch (err) {
        if (err instanceof TooSoon) return send(res, 429, { error: err.message });
        throw err;
      }
      try {
        const started = await pay.start(who.account.email, amount / UNITS_PER_PAYABLE[who.account.currency], ref, `${publicUrl?.origin ?? `http://${req.headers.host ?? ""}`}/`, who.account.currency);
        // The person is sent to this address, so it must be a real, encrypted one.
        if (!URL.canParse(started.url) || new URL(started.url).protocol !== "https:") throw new Error("no page to pay on was given");
        if (started.providerRef !== undefined) accounts.store.setProviderRef(ref, started.providerRef);
        return send(res, 200, { url: started.url });
      } catch (err) {
        process.stderr.write(`warning: could not start a payment (${err instanceof Error ? err.message : String(err)})\n`);
        return send(res, 502, { error: "The payment page could not be opened just now. Nothing was charged. Try again in a minute." });
      }
    }
    if (accounts !== undefined && accounts.payments !== undefined && route === "POST /api/topup/check") {
      // The person is back from the payment page. What their browser says is not believed: the company that took the payment is asked.
      const ref = (await readJson(req)).reference;
      const known = typeof ref === "string" && /^ladder-[0-9a-f]{24}$/.test(ref) ? accounts.store.payment(ref) : undefined;
      if (known === undefined || known.accountId !== who.id || typeof ref !== "string") return send(res, 404, { error: "That payment is not known here." });
      if (!known.added) {
        const said = await railNamed(known.rail)?.verify(ref, known.providerRef).catch(() => undefined);
        if (said === undefined) return send(res, 502, { error: "The payment could not be checked just now. If you paid, it will be added shortly." });
        if (said.paid) accounts.store.confirmPayment(ref, said.kobo, said.currency, known.rail);
      }
      return send(res, 200, { added: accounts.store.payment(ref)?.added === true, kobo: known.kobo, ...accounts.store.allowance(who.id) });
    }

    if (accounts?.usd !== undefined && route === "GET /api/places") return send(res, 200, { places: PLACES.map((p) => ({ code: p.code, name: p.name })) });
    if (accounts?.usd !== undefined && route === "POST /api/place") {
      const place = placeOf((await readJson(req)).country);
      if (place === undefined || who.account === undefined) return send(res, 400, { error: "Choose a country from the list." });
      if ([...jobs.values()].some((j) => j.who.id === who.id)) return send(res, 409, { error: "A task of yours is still running. Wait for it to finish first." });
      settle(who);
      // A balance is never converted between currencies: it is spent or sent back first.
      if (!accounts.store.setPlace(who.id, place.code, chargedIn(place))) return send(res, 409, { error: "You have money paid in, in another currency. Spend it or ask for it back before changing country." });
      return send(res, 200, { country: place.code });
    }

    if (accounts !== undefined && accounts.payments !== undefined && route === "POST /api/refund/ask") {
      if ((await readJson(req)).confirm !== true || who.account === undefined) return send(res, 400, { error: "Confirm that you want your unused balance back." });
      // A running task was promised this balance as its budget; taking the balance away under it would make its work free.
      if ([...jobs.values()].some((j) => j.who.id === who.id)) return send(res, 409, { error: "A task of yours is still running. Wait for it to finish first." });
      settle(who);
      const asked = accounts.store.askRefund(who.id);
      if (asked === undefined) return send(res, 400, { error: accounts.store.refundAsked(who.id) !== undefined ? "You have already asked. It is waiting to be dealt with." : "There is no paid balance to send back." });
      return send(res, 200, { ...accounts.store.allowance(who.id), ...refundNews(who.id) });
    }

    if (accounts !== undefined && route === "GET /api/export") {
      if (who.account === undefined) return send(res, 404, { error: "Not found." });
      if (downloading.has(who.id)) return send(res, 409, { error: "A download of yours is already being put together. Wait for it to finish." });
      downloading.add(who.id);
      try {
        const text = (path: string, value: unknown): { path: string; read: () => Promise<Buffer> } => ({ path, read: async () => Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8") });
        const parts = [
          text("account.json", { email: who.account.email, createdAt: new Date(who.account.createdAt).toISOString(), currency: who.account.currency, paidBalance: who.account.balanceKobo / UNITS_PER_MAJOR[who.account.currency], payments: accounts.store.entries(who.id, 10_000).map((e) => ({ at: new Date(e.at).toISOString(), amount: e.kobo / UNITS_PER_MAJOR[who.account?.currency ?? "NGN"], kind: e.kind, note: e.note })) }),
          text("tasks.json", (space.spending?.() ?? []).map((r) => ({ at: r.ts, project: r.project, task: r.task, model: r.model, outcome: r.outcome, seconds: r.seconds, cost: kobo(r.costUsd, who.account) / UNITS_PER_MAJOR[who.account?.currency ?? "NGN"] }))),
        ];
        let bytes = 0;
        for (const [name, p] of Object.entries(space.projects())) {
          parts.push(text(`conversations/${name}.json`, feeds.turns(name)));
          // A project whose history cannot be read is left out, and the rest still comes.
          const files = await currentVersion(p.path).then((v) => filesAt(p.path, v)).catch(() => []);
          bytes += files.reduce((sum, f) => sum + f.size, 0);
          for (const f of files) parts.push({ path: `projects/${name}/${f.path}`, read: () => readBlob(p.path, f) });
        }
        if (bytes > MAX_DOWNLOAD_BYTES) return send(res, 413, { error: `Your projects come to ${Math.round(bytes / 1048576)} MB together, which is more than can be downloaded at once (${MAX_DOWNLOAD_BYTES / 1048576} MB). Download them one at a time from "This project".` });
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="ladder-ai-everything.zip"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        await writeZip(res, parts).then(() => res.end(), () => res.destroy());
      } finally {
        downloading.delete(who.id);
      }
      return;
    }

    if (accounts !== undefined && route === "POST /api/account/delete") {
      const typed = cleanEmail((await readJson(req)).email);
      // Typed out, so that it cannot happen by a slip of the thumb or a page that tricks a click.
      if (who.account === undefined || typed !== who.account.email) return send(res, 400, { error: "Type your email address exactly to delete your account." });
      if ([...jobs.values()].some((j) => j.who.id === who.id)) return send(res, 409, { error: "A task of yours is still running. Stop it first." });
      // Files first: if they cannot be removed the account is still there to try again, not gone with its work left behind.
      sitesOn?.store.forgetAccount(who.id);
      accounts.erase(who.id);
      accounts.store.remove(who.id);
      feedsBy.delete(who.id);
      spaces.delete(who.id);
      for (const [t, p] of previews) if (p.owner === who.id) previews.delete(t);
      return send(res, 200, { deleted: true }, { "Set-Cookie": cookieFor("", 0) });
    }

    if (route === "GET /api/projects") {
      // The general conversation is a project underneath, but it is not one of the person's projects.
      return send(res, 200, { projects: Object.entries(space.projects()).filter(([name]) => name !== CHAT).map(([name, p]) => publicProject(name, p)), chat: true });
    }
    if (route === "GET /api/status" && url.searchParams.get("project") === CHAT) return send(res, 200, { ...(await cliJson(space, ["status", "--json", "--path", "/"])), project: { name: CHAT, title: "Chat", chat: true }, pending: [], busy: false });
    if (route === "GET /api/feed" && url.searchParams.get("project") === CHAT) return send(res, 200, { turns: feeds.turns(CHAT).slice(-60), busy: false, working: jobs.has(keyOf(CHAT)) });
    if (route === "GET /api/files" || route === "GET /api/file") {
      // The code as it was last saved, to read. Taken from the project's history, so a half-finished change is never shown.
      const found = project(space, url.searchParams.get("project"));
      if (!found || found[0] === CHAT) return send(res, 404, { error: "No such project." });
      const files = (await filesAt(found[1].path, await currentVersion(found[1].path))).filter((f) => !isSecretFile(f.path));
      if (route === "GET /api/files") return send(res, 200, { files: files.slice(0, MAX_FILES_LISTED).map((f) => ({ path: f.path, size: f.size })), more: Math.max(0, files.length - MAX_FILES_LISTED) });
      const file = files.find((f) => f.path === url.searchParams.get("path"));
      if (!file) return send(res, 404, { error: "No such file." });
      if (file.size > MAX_FILE_SHOWN) return send(res, 200, { text: null, why: "This file is too big to show here. Download the project to open it." });
      const bytes = await readBlob(found[1].path, file);
      if (bytes.includes(0)) return send(res, 200, { text: null, why: "This is not a text file (a picture, perhaps). Download the project to open it." });
      return send(res, 200, { text: bytes.toString("utf8") });
    }
    if (route === "GET /api/status") {
      const found = project(space, url.searchParams.get("project"));
      if (!found) return send(res, 404, { error: "No such project." });
      const status = await cliJson(space, ["status", "--json", "--path", found[1].path]);
      const pending = Array.isArray(status.pending) ? (status.pending as SavedResult[]).map(publicResult) : [];
      const proj = publicProject(found[0], found[1]);
      return send(res, 200, { ...status, project: proj, pending, busy: false });
    }
    if (route === "GET /api/feed") {
      const found = project(space, url.searchParams.get("project"));
      if (!found) return send(res, 404, { error: "No such project." });
      const saved = new Map(space.results(found[0]).map((r) => [r.runId, r]));
      // What became of each change is looked up now, not remembered: it may have been applied or undone from a terminal.
      const turns = feeds.turns(found[0]).slice(-60).map((t) => {
        const id = typeof t.result?.runId === "string" ? t.result.runId : undefined;
        const now = id !== undefined ? saved.get(id) : undefined;
        return id === undefined ? t : { ...t, result: { ...t.result, state: now ? (now.applied ? "kept" : "waiting") : "gone" } };
      });
      return send(res, 200, { turns, busy: false, working: jobs.has(keyOf(found[0])) });
    }
    if (route === "GET /api/versions") {
      const found = project(space, url.searchParams.get("project"));
      if (!found || found[1].managed !== true) return send(res, 404, { error: "This project has no versions here." });
      return send(res, 200, { versions: (await cliJson(space, ["versions", "--json", found[0]])).versions });
    }
    if (route === "GET /api/diff") {
      const found = project(space, url.searchParams.get("project"));
      const result = found ? space.results(found[0]).find((r) => r.runId === url.searchParams.get("run")) : undefined;
      if (!result || !existsSync(result.patchPath)) return send(res, 404, { error: "That change is no longer saved." });
      return send(res, 200, { patch: readFileSync(result.patchPath, "utf8").slice(0, 2 * 1024 * 1024) });
    }
    if (route === "GET /api/preview") {
      const found = project(space, url.searchParams.get("project"));
      const runId = url.searchParams.get("run") ?? undefined;
      if (!found || previewSource(space, found[0], runId) === undefined) return send(res, 404, { error: "There is nothing to show for that." });
      return send(res, 200, { path: `/preview/${previewToken(who, found[0], runId)}/` });
    }
    if (route === "GET /api/picture") {
      const found = project(space, url.searchParams.get("project"));
      const result = found ? space.results(found[0]).find((r) => r.runId === url.searchParams.get("run")) : undefined;
      if (result?.picturePath === undefined || !existsSync(result.picturePath)) return send(res, 404, { error: "There is no picture of that." });
      // A change never changes once made, so its picture is fetched once: it may be on someone's paid-for megabytes.
      res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff" });
      res.end(readFileSync(result.picturePath));
      return;
    }

    if (route === "GET /api/option") {
      const found = project(space, url.searchParams.get("project"));
      const option = found && space.picturesDir !== undefined ? findPicture(space.picturesDir, found[0], url.searchParams.get("id") ?? "", Number(url.searchParams.get("n"))) : undefined;
      if (!option) return send(res, 404, { error: "That picture is no longer saved." });
      // Shown only as a picture, but anyone can open its address, and a drawing is a kind of page: so it may do nothing at all.
      res.writeHead(200, { "Content-Type": PICTURE_TYPES[option.ext], "Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" });
      res.end(readFileSync(option.path));
      return;
    }

    if (sitesOn !== undefined && route === "GET /api/site") {
      const found = project(space, url.searchParams.get("project"));
      if (!found) return send(res, 404, { error: "No such project." });
      const site = sitesOn.store.of(who.id, found[0]);
      const current = site !== undefined ? await currentVersion(found[1].path).catch(() => undefined) : undefined;
      return send(res, 200, { site: site !== undefined ? publicSite(site, req, current) : null, canPublish: found[1].managed === true && found[1].verify.includes(OPENS_CHECK) });
    }
    if (route === "GET /api/download") {
      const found = project(space, url.searchParams.get("project"));
      if (!found) return send(res, 404, { error: "No such project." });
      if (downloading.has(who.id)) return send(res, 409, { error: "A download of yours is already being put together. Wait for it to finish." });
      downloading.add(who.id);
      try {
        const files = await filesAt(found[1].path, await currentVersion(found[1].path));
        const bytes = files.reduce((sum, f) => sum + f.size, 0);
        if (bytes > MAX_DOWNLOAD_BYTES) return send(res, 413, { error: `This project is ${Math.round(bytes / 1048576)} MB, which is more than can be downloaded from here (${MAX_DOWNLOAD_BYTES / 1048576} MB).` });
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${found[0]}.zip"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        // Once the download has begun there is no way left to send an error: a broken one is cut short instead.
        await writeZip(res, files.map((f) => ({ path: f.path, read: () => readBlob(found[1].path, f) }))).then(() => res.end(), () => res.destroy());
      } finally {
        downloading.delete(who.id);
      }
      return;
    }

    if (req.method !== "POST") return send(res, 404, { error: "Not found." });
    if (route === "POST /api/add-photo") {
      // The person's own photo. It arrives as the bytes themselves, with what it shows in the address, so nothing has to be unpacked.
      const found = project(space, url.searchParams.get("project"));
      if (!found || found[0] === CHAT) return send(res, 404, { error: "No such project." });
      if (found[1].managed !== true || !found[1].verify.includes(OPENS_CHECK) || space.picturesDir === undefined) return send(res, 400, { error: "Photos can be added to web pages made here." });
      const shows = (url.searchParams.get("shows") ?? "").replace(/\s+/g, " ").trim();
      if (shows.length === 0 || shows.length > 120) return send(res, 400, { error: "Say what the photo shows, in a few words." });
      if (jobs.has(keyOf(found[0]))) return send(res, 409, { error: "This project is being worked on. Add the photo when it finishes." });
      const folder = join(found[1].path, "pictures");
      if (existsSync(folder) && readdirSync(folder).length >= MAX_PICTURES_EACH) return send(res, 400, { error: `A project can hold up to ${MAX_PICTURES_EACH} pictures. Ask for one you no longer use to be removed first.` });
      // Said before any of it is read, so that the person gets the reason and not a dropped connection.
      if (Number(req.headers["content-length"]) > MAX_OWN_PHOTO) { res.setHeader("Connection", "close"); return send(res, 400, { error: "That photo is too large." }); }
      const photo = cleanPhoto(await readRaw(req, MAX_OWN_PHOTO, "That photo is too large."));
      if (photo === undefined) return send(res, 400, { error: "That could not be read as a photo. Use a JPEG picture." });
      const set = keepPictures(space.picturesDir, found[0], shows, [{ ext: "jpg", data: photo.data }], new Date());
      const used = await cliJson(space, ["use-picture", "--json", found[0], "--id", set.id, "--pick", "1"]);
      if (typeof used.path !== "string") return send(res, 500, { error: "The photo could not be saved." });
      const turn: FeedTurn = { ...newTurn(randomBytes(8).toString("hex"), "picture", true, shows, new Date()), status: "done", stage: "", text: "Your photo is in the project. Mention it in your next message, or put it on the page now.", pictures: { id: set.id, count: 1, used: { "1": used.path } }, own: true };
      feeds.add(found[0], turn);
      feeds.save(found[0]);
      return send(res, 200, { path: used.path, shows, width: photo.width, height: photo.height });
    }
    const body = await readJson(req);
    const found = project(space, body.project);
    if (route === "POST /api/stop") {
      const job = typeof body.project === "string" ? jobs.get(keyOf(body.project)) : undefined;
      if (job?.child) job.child.kill("SIGINT");
      else if (job) {
        // Still in line: nothing was started, so there is nothing to wait for.
        waiting.splice(waiting.indexOf(job), 1);
        advance(job.turn, { type: "result", passed: false, interrupted: true }, new Date());
        jobs.delete(job.key);
        feeds.save(job.project);
        placeInLine();
      }
      return send(res, 200, { ok: true });
    }
    if (route === "POST /api/new") {
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length === 0 || title.length > 80 || title.startsWith("-")) return send(res, 400, { error: "Give the project a name (up to 80 characters)." });
      if (accounts !== undefined && Object.keys(space.projects()).filter((n) => n !== CHAT).length >= MAX_PROJECTS_EACH) return send(res, 400, { error: `You can have up to ${MAX_PROJECTS_EACH} projects here.` });
      const kind = body.kind === undefined || body.kind === "page" ? [] : isProgramKind(body.kind) ? ["--kind", body.kind] : undefined;
      if (kind === undefined) return send(res, 400, { error: "Choose a web page, a Python program or a JavaScript program." });
      const made = await cliJson(space, ["new", "--json", title, ...kind, ...(body.allowFree === true ? ["--allow-free"] : [])]);
      return send(res, 200, { name: made.name });
    }
    if (route === "POST /api/chat" || route === "POST /api/chat/clear") {
      if (jobs.has(keyOf(CHAT))) return send(res, 409, { error: route === "POST /api/chat" ? "Wait for the answer, or stop it first." : "Wait for the answer, or stop it, before starting afresh." });
      if (route === "POST /api/chat/clear") {
        // Forgets the conversation: what was said, and what the assistant remembers of it.
        if (space.projects()[CHAT] !== undefined) await cliJson(space, ["remove", "--json", CHAT, "--delete-files"]);
        feeds.forget(CHAT);
        return send(res, 200, { cleared: true });
      }
      if (accounts !== undefined && [...jobs.values()].some((j) => j.who.id === who.id)) return send(res, 409, { error: "You already have a task running in a project. Wait for it or stop it first." });
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (task.length === 0 || task.length > 20_000) return send(res, 400, { error: "Write your message (up to 20,000 characters)." });
      const turn = newTurn(randomBytes(8).toString("hex"), "ask", false, task, new Date());
      const job: Job = { who, key: keyOf(CHAT), project: CHAT, args: ["chat", "--json", task], turn };
      jobs.set(job.key, job);
      feeds.add(CHAT, turn);
      if (running() < limit) begin(job);
      else { waiting.push(job); placeInLine(); }
      return send(res, 200, { id: turn.id });
    }
    if (!found || found[0] === CHAT) return send(res, 404, { error: "No such project." });

    if (route === "POST /api/exec") {
      // Running a program costs no model money, but it does cost this machine's time: one at a time each, and not without end.
      if (found[1].kind === undefined || found[1].managed !== true) return send(res, 400, { error: "Only a program made here can be run." });
      const input = typeof body.input === "string" ? body.input : "";
      if (input.length > RUN_INPUT_CHARS) return send(res, 400, { error: `The input is too long; use up to ${RUN_INPUT_CHARS.toLocaleString("en")} characters.` });
      if (executing.has(who.id)) return send(res, 409, { error: "Your program is already running. Wait for it to finish." });
      if (executing.size >= limit) return send(res, 429, { error: "Many programs are being run right now. Try again in a moment." });
      const hourAgo = Date.now() - 3_600_000;
      const mine = (executed.get(who.id) ?? []).filter((at) => at > hourAgo);
      if (mine.length >= MAX_EXECS_PER_HOUR) return send(res, 429, { error: `You can run a program ${MAX_EXECS_PER_HOUR} times an hour here. Try again later.` });
      executed.set(who.id, [...mine, Date.now()]);
      executing.add(who.id);
      try {
        // What is typed in goes by the environment, never as an argument, so no input can be read as an option.
        const done = await cliJson(space, ["exec", "--json", found[0]], (RUN_SECONDS + 40) * 1000, { LADDER_EXEC_INPUT: input });
        return send(res, 200, { output: String(done.output ?? ""), ended: String(done.ended ?? ""), ok: done.ok === true, seconds: Number(done.seconds) || 0 });
      } finally {
        executing.delete(who.id);
      }
    }

    if (route === "POST /api/run") {
      if (jobs.has(keyOf(found[0]))) return send(res, 409, { error: "This project is already being worked on. Wait for it or stop it first." });
      // One task each at a time where the machine is shared: fair to the others, and a budget cannot be spent twice at once.
      if (accounts !== undefined && [...jobs.values()].some((j) => j.who.id === who.id)) return send(res, 409, { error: "You already have a task running in another project. Wait for it or stop it first." });
      const mode = body.mode === "ask" || body.mode === "plan" || body.mode === "picture" ? body.mode : "run";
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (task.length === 0 || task.length > 20_000) return send(res, 400, { error: "Write what you want done (up to 20,000 characters)." });
      // One conversation per project, the same from every device.
      const thread = `web-${found[0]}`.slice(0, 64);
      const startTier = typeof body.startTier === "string" && NAME.test(body.startTier) ? body.startTier : undefined;
      // Pictures sent along with the message. Only ones really in the project count, and what each shows is told
      // to the model in words, because the models that write the page cannot look at a picture.
      const attached = mode === "run" && Array.isArray(body.attached) ? [...new Set(body.attached.filter((a): a is string => typeof a === "string" && PICTURE_PATH.test(a) && existsSync(join(found[1].path, a))))].slice(0, MAX_ATTACHED) : [];
      const showing = (path: string): string => feeds.turns(found[0]).find((t) => t.pictures !== undefined && Object.values(t.pictures.used).includes(path))?.task ?? "";
      const told = attached.length === 0 ? task : `${task}\n\nAttached with this message, and already saved in the project: ${attached.map((a) => (showing(a) ? `${a} (it shows: ${showing(a)})` : a)).join("; ")}. Use ${attached.length === 1 ? "this picture" : "these pictures"} on the page as asked, by ${attached.length === 1 ? "that path" : "those paths"}, with alt text saying what ${attached.length === 1 ? "it shows" : "each shows"}. Do not draw a replacement or link to a picture from elsewhere.`;
      // Arguments are passed as a list, never through a shell, and options sit where the task text cannot be mistaken for one.
      const args = [mode, "--json", ...(mode !== "picture" ? ["--thread", thread] : []), ...(mode === "run" && startTier !== undefined ? ["--start", startTier] : []), found[0], told, ...(mode === "run" && body.failingOk === true ? ["--failing-ok"] : []), ...(mode === "picture" && body.photo === true ? ["--photo"] : [])];
      const turn = newTurn(randomBytes(8).toString("hex"), mode, mode === "picture" && body.photo === true, task, new Date());
      if (attached.length > 0) turn.attached = attached;
      const job: Job = { who, key: keyOf(found[0]), project: found[0], args, turn };
      jobs.set(job.key, job);
      feeds.add(found[0], turn);
      if (running() < limit) begin(job);
      else { waiting.push(job); placeInLine(); }
      return send(res, 200, { id: turn.id });
    }

    if (route === "POST /api/rename") {
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length === 0 || title.length > 80 || title.startsWith("-")) return send(res, 400, { error: "Give the project a name (up to 80 characters)." });
      return send(res, 200, { title: (await cliJson(space, ["rename", "--json", found[0], title])).title });
    }
    if (sitesOn !== undefined && route === "POST /api/publish") {
      if (found[1].managed !== true || !found[1].verify.includes(OPENS_CHECK)) return send(res, 400, { error: "Only web pages made here can be published." });
      // The name is asked for the first time. After that, publishing again keeps it unless another is given.
      const name = typeof body.name === "string" ? body.name.trim().toLowerCase() : sitesOn.store.of(who.id, found[0])?.name;
      if (name === undefined) return send(res, 400, { error: "Choose a name for the site's address." });
      try {
        const site = await sitesOn.store.publish(who.id, found[0], name, found[1].path);
        return send(res, 200, { site: publicSite(site, req, site.version) });
      } catch (err) {
        if (err instanceof SiteProblem) return send(res, 400, { error: err.message });
        throw err;
      }
    }
    if (sitesOn !== undefined && route === "POST /api/unpublish") {
      if (sitesOn.store.of(who.id, found[0])?.takenDown !== undefined) return send(res, 400, { error: "This site was taken down. It is already off the internet." });
      sitesOn.store.unpublish(who.id, found[0]);
      return send(res, 200, { site: null });
    }
    if (route === "POST /api/remove") {
      // The name typed out, so a project cannot be lost to a slip of the thumb.
      if (typeof body.confirm !== "string" || body.confirm.length === 0 || (body.confirm !== found[0] && body.confirm !== found[1].title)) return send(res, 400, { error: "Type the project's name exactly to remove it." });
      if (jobs.has(keyOf(found[0]))) return send(res, 409, { error: "This project is being worked on. Stop it first." });
      // A project ladder made is deleted, files and all. A folder that was only pointed at is let go of and left as it is.
      const gone = await cliJson(space, ["remove", "--json", found[0], ...(found[1].managed === true ? ["--delete-files"] : [])]);
      if (gone.deletedFiles === true) feeds.forget(found[0]);
      sitesOn?.store.unpublish(who.id, found[0]);
      for (const [t, p] of previews) if (p.owner === who.id && p.project === found[0]) previews.delete(t);
      return send(res, 200, { removed: true, deletedFiles: gone.deletedFiles === true });
    }

    if (route === "POST /api/use-picture") {
      const id = typeof body.id === "string" && NAME.test(body.id) ? body.id : undefined;
      if (id === undefined || typeof body.n !== "number" || !Number.isInteger(body.n) || body.n < 1) return send(res, 400, { error: "Which picture?" });
      const used = await cliJson(space, ["use-picture", "--json", found[0], "--id", id, "--pick", String(body.n)]);
      const turn = feeds.turns(found[0]).find((t) => t.pictures?.id === id);
      if (turn?.pictures && typeof used.path === "string") { turn.pictures.used[String(body.n)] = used.path; feeds.save(found[0]); }
      return send(res, 200, { path: used.path });
    }

    if (route === "POST /api/back") {
      const version = typeof body.version === "string" && /^[0-9a-f]{7,40}$/.test(body.version) ? body.version : undefined;
      if (version === undefined || found[1].managed !== true) return send(res, 400, { error: "Which version?" });
      if (jobs.has(keyOf(found[0]))) return send(res, 409, { error: "Wait for the current task to finish first." });
      return send(res, 200, await cliJson(space, ["back", "--json", found[0], "--to", version]));
    }

    const runId = typeof body.run === "string" && NAME.test(body.run) ? body.run : undefined;
    if (runId === undefined) return send(res, 400, { error: "Which change?" });
    const action = { "POST /api/apply": "apply", "POST /api/discard": "discard", "POST /api/undo": "undo" }[route];
    if (action === undefined) return send(res, 404, { error: "Not found." });
    return send(res, 200, await cliJson(space, [action, "--json", found[0], "--run", runId]));
  }

  /** One request to a published site. */
  function site(req: IncomingMessage, res: ServerResponse, url: URL, name: string): void {
    if (sitesOn === undefined) return;
    const found = siteNameProblem(name) === undefined ? sitesOn.store.byName(name) : undefined;
    sendSite(req, res, url, {
      site: found,
      folder: found !== undefined ? sitesOn.store.folder(found.name) : undefined,
      indexed: sitesOn.indexed,
      report: (page, reason, detail) => {
        // A report that could not be kept anyway does not count against the visitor's few.
        if (found === undefined || REPORT_REASONS[reason] === undefined) return false;
        const from = caller(req);
        const recent = (reportAsks.get(from) ?? []).filter((t) => t > Date.now() - 3_600_000);
        if (recent.length >= REPORTS_PER_HOUR) return false;
        reportAsks.set(from, [...recent, Date.now()]);
        if (reportAsks.size > 10_000) for (const [k, v] of reportAsks) if (v.every((t) => t <= Date.now() - 3_600_000)) reportAsks.delete(k);
        if (!sitesOn.store.report(found.name, page, reason, detail)) return false;
        // One message an hour for each site, however many reports come: the rest wait in "ladder reports".
        if (sitesOn.tell !== undefined && (toldAbout.get(found.name) ?? 0) < Date.now() - 3_600_000) {
          toldAbout.set(found.name, Date.now());
          sitesOn.tell(`Report: ${found.name}`, `Someone reported ${siteOrigin(found.name, req)}${page.startsWith("/") ? page.slice(0, 300) : "/"}\n\nReason: ${REPORT_REASONS[reason] ?? reason}\n${detail.length > 0 ? `They wrote: ${detail.slice(0, 1000)}\n` : ""}\nTo read every open report: ladder reports\nTo take the site down: ladder takedown ${found.name} "<why>"\n`).catch((err: unknown) => {
            process.stderr.write(`warning: could not send a report by email (${err instanceof Error ? err.message : String(err)}); it is kept, and "ladder reports" shows it.\n`);
          });
        }
        return true;
      },
    });
  }

  const server = createServer((req, res) => {
    // Anyone who can reach the port chooses this text, so a malformed one must not bring the server down.
    if (!URL.canParse(req.url ?? "/", "http://localhost")) { send(res, 400, { error: "Bad request." }); return; }
    const url = new URL(req.url ?? "/", "http://localhost");
    // A published site's address. Dealt with before anything else: on these names there is no app, no API and nobody signed in.
    const named = hostName(req.headers.host);
    if (sitesOn !== undefined && (named === sitesOn.domain || named.endsWith(`.${sitesOn.domain}`))) { site(req, res, url, named.slice(0, Math.max(0, named.length - sitesOn.domain.length - 1))); return; }
    // A request naming a host this server does not answer to comes from a hostile page (DNS rebinding).
    if (!hosts().has(hostName(req.headers.host)) && hostName(req.headers.host) !== publicUrl?.hostname.toLowerCase()) { send(res, 403, { error: "Unknown host." }); return; }
    // Changes must come from the app's own pages, as JSON: a form on another site can send neither.
    if (req.method === "POST") {
      const origin = req.headers.origin;
      // "null" and other unparseable origins (sandboxed frames, file pages) are refused, not crashed on.
      // Port included: another program on this computer (a site under development, say) is a different origin.
      const sameOrigin = origin === undefined || (URL.canParse(origin) && new URL(origin).host.toLowerCase() === (req.headers.host ?? "").toLowerCase());
      // A photo is the one thing sent as itself. Like JSON, its kind is one a form cannot send, and a page elsewhere cannot send without asking first.
      const kind = req.headers["content-type"] ?? "";
      const expected = url.pathname === "/api/add-photo" ? kind === "image/jpeg" : kind.startsWith("application/json");
      if (!sameOrigin || !expected) { send(res, 403, { error: "Refused." }); return; }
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
      const source = shown ? previewSource(spaceOf(shown.owner), shown.project, shown.run) : undefined;
      const here = req.headers.host ?? "";
      // The host name has been checked above; this makes sure nothing but a name and a port goes into the page's policy.
      if (!source || !/^[\w.[\]:-]+$/.test(here)) { send(res, 404, { error: "That preview is no longer available. Open it again." }); return; }
      const scheme = publicUrl?.protocol ?? "http:";
      sendPreview(req, res, source, asked[2] ?? "", `${scheme}//${here}/preview/${asked[1] ?? ""}/`, `${scheme}//${here}`);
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
  server.on("close", () => { for (const job of jobs.values()) job.child?.kill("SIGINT"); for (const stop of closing) stop(); });
  return server;
}
