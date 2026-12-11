import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import { resolvePreview, sendFile, servable } from "./preview.js";
import { baseEnv } from "./proc.js";

/**
 * Publishing: a person's page, made public at an address of its own.
 *
 * What is public is a copy of one saved version, never the folder being
 * worked in. The pages were written by a model for a stranger, and now anyone
 * on the internet can be sent to them, so three things hold:
 *
 *  - Each site lives at its own name under a domain that is NOT the app's.
 *    A browser treats it as a different site: it cannot see or use anyone's
 *    sign-in to Ladder.
 *  - Its pages may load and send only to themselves. A form cannot post
 *    anywhere and no script can send in the background. (A page can still
 *    link or send the visitor to another address; nothing a server says can
 *    stop that, which is why the next point exists.)
 *  - Every page carries a way to report it, every report is kept, and the
 *    operator can take a site down with one command.
 */

const run = promisify(execFile);

/** Something the person can put right: shown to them as it is. */
export class SiteProblem extends Error {}

export const MAX_SITES_EACH = 3;
export const MAX_SITE_BYTES = 20 * 1024 * 1024;
const MAX_SITE_FILES = 2000;
/** A download is put together in memory one file at a time, on a machine other people are using. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_OPEN_REPORTS_PER_SITE = 50;

export interface VersionFile { path: string; blob: string; size: number }

/** Git, read-only, with nothing of the machine's own in the way (as in starter.ts). */
async function git(dir: string, args: string[], maxBuffer = 32 * 1024 * 1024): Promise<Buffer> {
  const { stdout } = await run("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { env: baseEnv(), maxBuffer, encoding: "buffer" });
  return stdout;
}

/** The saved version a project is at now. */
export async function currentVersion(projectPath: string): Promise<string> {
  return (await git(projectPath, ["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim();
}

/**
 * The ordinary files of one saved version. Read from the project's history
 * and not its folder, so half-finished work is never included. Links and
 * anything with an odd name are left out: a link could point at a file that
 * is not the project's.
 */
export async function filesAt(projectPath: string, version: string): Promise<VersionFile[]> {
  if (!/^[0-9a-f]{40,64}$/.test(version)) throw new Error("not a version");
  const listed = (await git(projectPath, ["ls-tree", "-r", "-z", "-l", version])).toString("utf8").split("\0");
  const files: VersionFile[] = [];
  for (const line of listed) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(line);
    if (!m) continue;
    const [, mode, type, blob, size, path] = m as unknown as [string, string, string, string, string, string];
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    if (path.startsWith("/") || /[\0\\]/.test(path) || path.split("/").some((p) => p === "" || p === "." || p === "..")) continue;
    files.push({ path, blob, size: Number(size) });
  }
  return files;
}

export async function readBlob(projectPath: string, file: VersionFile): Promise<Buffer> {
  return git(projectPath, ["cat-file", "blob", file.blob], file.size + 1024);
}

/**
 * Writes a zip file, one entry at a time, waiting whenever the reader falls
 * behind. Plain zip with UTF-8 names: every phone and computer opens it.
 */
export async function writeZip(out: Writable, files: { path: string; read: () => Promise<Buffer> }[]): Promise<void> {
  const put = (chunk: Buffer): Promise<void> => new Promise((done, fail) => {
    if (out.destroyed) { fail(new Error("the download was closed")); return; }
    if (out.write(chunk)) done();
    else { out.once("drain", done); out.once("close", () => fail(new Error("the download was closed"))); }
  });
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const data = await file.read();
    const packed = deflateRawSync(data);
    const name = Buffer.from(file.path, "utf8");
    const sum = crc32(data);
    // Fields shared by the entry's own header and its line in the index at the end.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt16LE(0x0800, 2); // names are UTF-8
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(0, 6); // time: none. A fixed date keeps two downloads of one version identical.
    common.writeUInt16LE(0x21, 8); // 1 January 1980
    common.writeUInt32LE(sum, 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    common.writeUInt16LE(0, 24);
    const head = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), common, name]);
    const line = Buffer.alloc(46);
    line.writeUInt32LE(0x02014b50, 0);
    line.writeUInt16LE(0x0314, 4); // made on Unix
    common.copy(line, 6);
    line.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    line.writeUInt32LE(offset, 42);
    central.push(line, name);
    await put(head);
    await put(packed);
    offset += head.length + packed.length;
  }
  const index = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  await put(index);
  await put(end);
}

/** Names that would read as part of the service itself. */
const RESERVED = new Set(["www", "app", "api", "mail", "email", "smtp", "ftp", "admin", "administrator", "root", "ladder", "ladderai", "ladder-ai", "status", "help", "support", "billing", "pay", "payment", "payments", "signin", "sign-in", "login", "log-in", "account", "accounts", "secure", "security", "verify", "official", "staff", "team", "abuse", "report", "legal", "terms", "privacy", "blog", "docs", "test", "localhost"]);
/** Words that, standing alone in a name, claim to be an institution people trust with money or papers. */
const TRUSTED_WORDS = new Set(["bank", "banking", "login", "signin", "verify", "verification", "secure", "wallet", "password", "official", "support", "customercare", "refund", "bvn", "nin", "otp", "pin", "atm", "uba", "gtb", "gtco", "fcmb", "opay", "kuda", "mtn", "airtel", "glo", "cbn", "nimc", "jamb", "waec", "neco", "firs", "efcc", "nnpc", "apple", "meta", "visa", "mastercard", "verve", "remita", "nibss", "interswitch"]);
/** Names long and particular enough to be refused wherever they appear. */
const TRUSTED_ANYWHERE = ["paystack", "flutterwave", "gtbank", "firstbank", "zenithbank", "accessbank", "unionbank", "sterlingbank", "wemabank", "fidelitybank", "ecobank", "stanbic", "moniepoint", "palmpay", "opay", "kudabank", "google", "gmail", "facebook", "whatsapp", "instagram", "tiktok", "telegram", "microsoft", "outlook", "paypal", "binance", "bybit", "coinbase", "amazon", "netflix", "jumia", "konga", "9mobile"];

/** What is wrong with a site name, in words for the person choosing it; undefined if it will do. */
export function siteNameProblem(name: string): string | undefined {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name)) return "Use small letters, numbers and dashes only, starting and ending with a letter or number.";
  if (name.length < 3 || name.length > 32) return "Use from 3 to 32 characters.";
  // "xn--" is how look-alike letters from other alphabets are written.
  if (name.includes("--")) return "Do not put two dashes together.";
  if (RESERVED.has(name)) return "That name is kept for the service itself. Choose another.";
  if (name.split("-").some((w) => TRUSTED_WORDS.has(w)) || TRUSTED_ANYWHERE.some((w) => name.replaceAll("-", "").includes(w))) return "That name could be mistaken for a bank, a company or an office. Choose one that is plainly yours.";
  return undefined;
}

export interface Site {
  name: string;
  accountId: string;
  project: string;
  /** The saved version that is public. */
  version: string;
  publishedAt: number;
  updatedAt: number;
  bytes: number;
  /** Set when the operator has taken it down: the reason, shown to its owner. */
  takenDown?: string;
}

export const REPORT_REASONS: Record<string, string> = {
  pretending: "It pretends to be a bank, a company or someone else",
  details: "It asks for passwords, PINs or card details",
  scam: "It is a scam, or sells something illegal",
  abuse: "It is abusive, hateful or sexual",
  rights: "It uses my work, name or picture without permission",
  other: "Something else",
};

export interface Report { id: number; site: string; at: number; page: string; reason: string; detail: string; open: boolean }

interface SiteRow { name: string; account_id: string; project: string; version: string; published_at: number; updated_at: number; bytes: number; taken_down_at: number | null; taken_down_why: string | null }
const toSite = (r: SiteRow): Site => ({ name: r.name, accountId: r.account_id, project: r.project, version: r.version, publishedAt: r.published_at, updatedAt: r.updated_at, bytes: r.bytes, ...(r.taken_down_at !== null ? { takenDown: r.taken_down_why ?? "" } : {}) });

export class Sites {
  private readonly db: DatabaseSync;

  /** `file` is the same database the accounts are in, so one backup holds both; `dir` is where the public copies are kept. */
  constructor(file: string, private readonly dir: string, private readonly now: () => number = Date.now) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    this.db = new sqlite.DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites (name TEXT PRIMARY KEY, account_id TEXT NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL, published_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, bytes INTEGER NOT NULL, taken_down_at INTEGER, taken_down_why TEXT, UNIQUE (account_id, project));
      CREATE TABLE IF NOT EXISTS site_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, at INTEGER NOT NULL, page TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT NOT NULL, handled_at INTEGER);
    `);
  }

  close(): void { this.db.close(); }

  /** Where a site's public copy is. The name is checked here as well: it becomes a folder name. */
  folder(name: string): string {
    if (siteNameProblem(name) !== undefined) throw new Error("not a site name");
    return join(this.dir, name);
  }

  byName(name: string): Site | undefined {
    const row = this.db.prepare("SELECT * FROM sites WHERE name = ?").get(name) as SiteRow | undefined;
    return row && toSite(row);
  }

  of(accountId: string, project: string): Site | undefined {
    const row = this.db.prepare("SELECT * FROM sites WHERE account_id = ? AND project = ?").get(accountId, project) as SiteRow | undefined;
    return row && toSite(row);
  }

  list(accountId: string): Site[] {
    return (this.db.prepare("SELECT * FROM sites WHERE account_id = ? ORDER BY published_at").all(accountId) as unknown as SiteRow[]).map(toSite);
  }

  all(): Site[] {
    return (this.db.prepare("SELECT * FROM sites ORDER BY published_at").all() as unknown as SiteRow[]).map(toSite);
  }

  /**
   * Makes the project's current saved version public under `name`, or brings
   * an already public site up to date. Everything is checked and copied
   * aside first; the public copy changes in one step at the end, so visitors
   * never see half of one version and half of another.
   */
  async publish(accountId: string, project: string, name: string, projectPath: string): Promise<Site> {
    const bad = siteNameProblem(name);
    if (bad !== undefined) throw new SiteProblem(bad);
    const refuse = (): Site | undefined => {
      const mine = this.of(accountId, project);
      if (mine?.takenDown !== undefined) throw new SiteProblem("This site was taken down, so it cannot be published again.");
      // One site taken down stops the rest: someone publishing harmful pages does not get two more tries.
      if (this.list(accountId).some((s) => s.takenDown !== undefined)) throw new SiteProblem("One of your sites was taken down, so you cannot publish for now.");
      if (mine === undefined && this.list(accountId).length >= MAX_SITES_EACH) throw new SiteProblem(`You can have up to ${MAX_SITES_EACH} sites published. Unpublish one first.`);
      const holder = this.byName(name);
      if (holder !== undefined && (holder.accountId !== accountId || holder.project !== project)) throw new SiteProblem("That name is taken. Choose another.");
      return mine;
    };
    refuse();
    const version = await currentVersion(projectPath);
    const files = (await filesAt(projectPath, version)).filter((f) => servable(f.path));
    if (!files.some((f) => f.path === "index.html")) throw new SiteProblem("This project has no front page (index.html) to show yet.");
    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    if (files.length > MAX_SITE_FILES) throw new SiteProblem(`This project has ${files.length} files, and a published site can have up to ${MAX_SITE_FILES}.`);
    if (bytes > MAX_SITE_BYTES) throw new SiteProblem(`This project is ${(bytes / 1048576).toFixed(1)} MB, and a published site can be up to ${MAX_SITE_BYTES / 1048576} MB. Smaller pictures usually fix this.`);

    const fresh = join(this.dir, `.new-${randomBytes(8).toString("hex")}`);
    const old = join(this.dir, `.old-${randomBytes(8).toString("hex")}`);
    try {
      for (const f of files) {
        mkdirSync(dirname(join(fresh, f.path)), { recursive: true });
        writeFileSync(join(fresh, f.path), await readBlob(projectPath, f), { mode: 0o600 });
      }
      // From here to the end nothing waits, so nobody else's publish can come between the check and the change.
      const mine = refuse();
      const now = this.now();
      const target = this.folder(name);
      if (mine !== undefined) this.db.prepare("UPDATE sites SET name = ?, version = ?, updated_at = ?, bytes = ? WHERE account_id = ? AND project = ?").run(name, version, now, bytes, accountId, project);
      else this.db.prepare("INSERT INTO sites (name, account_id, project, version, published_at, updated_at, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)").run(name, accountId, project, version, now, now, bytes);
      if (existsSync(target)) renameSync(target, old);
      renameSync(fresh, target);
      if (mine !== undefined && mine.name !== name) rmSync(this.folder(mine.name), { recursive: true, force: true });
    } finally {
      rmSync(fresh, { recursive: true, force: true });
      rmSync(old, { recursive: true, force: true });
    }
    const made = this.of(accountId, project);
    if (made === undefined) throw new Error("the site was not recorded");
    return made;
  }

  /**
   * Takes a project's site off the internet and frees its name. A site the
   * operator took down keeps its record: the name stays out of use, and its
   * owner stays unable to publish, until the operator says otherwise.
   */
  unpublish(accountId: string, project: string): boolean {
    const site = this.of(accountId, project);
    if (site === undefined) return false;
    rmSync(this.folder(site.name), { recursive: true, force: true });
    if (site.takenDown === undefined) this.db.prepare("DELETE FROM sites WHERE name = ?").run(site.name);
    return site.takenDown === undefined;
  }

  /** Everything an account published, when the account is deleted. */
  forgetAccount(accountId: string): void {
    for (const site of this.list(accountId)) this.unpublish(accountId, site.project);
  }

  /** Records a visitor's report. Returns false when the site already has more open reports than anyone will read. */
  report(site: string, page: string, reason: string, detail: string): boolean {
    if (REPORT_REASONS[reason] === undefined || this.byName(site) === undefined) return false;
    const open = (this.db.prepare("SELECT COUNT(*) AS n FROM site_reports WHERE site = ? AND handled_at IS NULL").get(site) as { n: number }).n;
    if (open >= MAX_OPEN_REPORTS_PER_SITE) return false;
    this.db.prepare("INSERT INTO site_reports (site, at, page, reason, detail) VALUES (?, ?, ?, ?, ?)").run(site, this.now(), page.slice(0, 300), reason, detail.slice(0, 1000));
    return true;
  }

  reports(includeHandled = false): Report[] {
    const rows = this.db.prepare(`SELECT id, site, at, page, reason, detail, handled_at FROM site_reports ${includeHandled ? "" : "WHERE handled_at IS NULL"} ORDER BY id`).all() as unknown as { id: number; site: string; at: number; page: string; reason: string; detail: string; handled_at: number | null }[];
    return rows.map((r) => ({ id: r.id, site: r.site, at: r.at, page: r.page, reason: r.reason, detail: r.detail, open: r.handled_at === null }));
  }

  /** Deletes reports older than `days`, dealt with or not: what visitors wrote is not kept for ever. Returns how many went. */
  dropOldReports(days: number): number {
    return Number(this.db.prepare("DELETE FROM site_reports WHERE at < ?").run(this.now() - days * 86_400_000).changes);
  }

  /** Marks a site's reports as dealt with, whatever was decided. Returns how many there were. */
  settleReports(site: string): number {
    return Number(this.db.prepare("UPDATE site_reports SET handled_at = ? WHERE site = ? AND handled_at IS NULL").run(this.now(), site).changes);
  }

  /** Stops a site being shown, and says why to its owner. The copy is kept in case this was a mistake. */
  takeDown(name: string, why: string): boolean {
    const done = Number(this.db.prepare("UPDATE sites SET taken_down_at = ?, taken_down_why = ? WHERE name = ?").run(this.now(), why.slice(0, 300), name).changes) > 0;
    if (done) this.settleReports(name);
    return done;
  }

  putBack(name: string): boolean {
    return Number(this.db.prepare("UPDATE sites SET taken_down_at = NULL, taken_down_why = NULL WHERE name = ? AND taken_down_at IS NOT NULL").run(name).changes) > 0;
  }
}

const escapeHtml = (v: string): string => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/** Ladder's own pages on a site's address (not found, taken down, the report form): plain, and able to do nothing but post that form. */
function ownPage(res: ServerResponse, status: number, title: string, body: string, head: boolean): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
  });
  res.end(head ? "" : `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1c2420;background:#fff}main{max-width:34rem;margin:0 auto;padding:2rem 1rem}h1{font-size:1.4rem}label{display:block;padding:.45rem 0}textarea{display:block;width:100%;min-height:6rem;font:inherit;padding:.5rem;margin:.4rem 0 1rem;border:1px solid #8a938e;border-radius:6px}button{font:inherit;font-weight:600;padding:.7rem 1.2rem;border:0;border-radius:6px;background:#1f3a8a;color:#fff}p.soft{color:#55605a}@media(prefers-color-scheme:dark){body{background:#14181a;color:#e8ece9}p.soft{color:#a9b3ad}textarea{background:#1d2326;color:inherit}}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`);
}

/** The line added to every published page. Styled from nothing, so the page's own styles do not reach it by accident. */
function badge(page: string): string {
  const base = "all:initial;font:13px/1.4 system-ui,sans-serif;color:#3c4541";
  return `<div style="${base};display:block;padding:10px 16px;text-align:center;background:#f3f4f1;border-top:1px solid #d5d9d4">Made with Ladder AI · <a href="/_ladder/report?page=${encodeURIComponent(page)}" rel="nofollow" style="${base};color:#1f3a8a;text-decoration:underline;cursor:pointer">Report this page</a></div>`;
}

/** Pure: the page with the report line at its foot. */
export function withBadge(html: string, page: string): string {
  const at = html.toLowerCase().lastIndexOf("</body>");
  return at === -1 ? html + badge(page) : html.slice(0, at) + badge(page) + html.slice(at);
}

export interface SiteRequest {
  /** The site the address names, if there is one. */
  site: Site | undefined;
  /** Where its public copy is. */
  folder: string | undefined;
  /** Whether search engines may list it. */
  indexed: boolean;
  /** Called with a visitor's report; false means it was not taken (too many, or too fast). */
  report: (page: string, reason: string, detail: string) => boolean;
}

/** Answers one request made to a published site's address. */
export function sendSite(req: IncomingMessage, res: ServerResponse, url: URL, q: SiteRequest): void {
  const head = req.method === "HEAD";
  const { site } = q;
  if (site === undefined || q.folder === undefined) { ownPage(res, 404, "There is no site here", '<p class="soft">Check the address. Sites made with Ladder AI can be unpublished by their owners at any time.</p>', head); return; }

  if (url.pathname === "/_ladder/report") {
    if (req.method === "POST") {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => { size += c.length; if (size > 8192) req.destroy(); else chunks.push(c); });
      req.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const taken = q.report(form.get("page") ?? "/", form.get("reason") ?? "", form.get("detail") ?? "");
        if (taken) ownPage(res, 200, "Thank you", "<p>Your report has been sent to the people who run this service. They read every one.</p>", false);
        else ownPage(res, 429, "Not sent", "<p>That report could not be taken just now. Choose a reason, or try again in an hour.</p>", false);
      });
      req.on("error", () => res.destroy());
      return;
    }
    const page = (url.searchParams.get("page") ?? "/").slice(0, 300);
    const reasons = Object.entries(REPORT_REASONS).map(([key, text]) => `<label><input type="radio" name="reason" value="${key}" required> ${escapeHtml(text)}</label>`).join("");
    ownPage(res, 200, "Report this page", `<p class="soft">This site was made by one of the people who use Ladder AI, not by Ladder AI itself. If something is wrong with it, tell us.</p><form method="post" action="/_ladder/report"><input type="hidden" name="page" value="${escapeHtml(page)}">${reasons}<label for="detail">Anything that would help us understand (optional)</label><textarea id="detail" name="detail" maxlength="1000"></textarea><button type="submit">Send report</button></form>`, head);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return; }
  if (site.takenDown !== undefined) { ownPage(res, 410, "This site has been taken down", '<p class="soft">It was removed by the people who run this service.</p>', head); return; }

  const headers: Record<string, string> = {
    // Only itself: nothing loaded from, sent to or posted to anywhere else, and never shown inside another site's page.
    "Content-Security-Policy": ["default-src 'self' data: blob:", "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:", "style-src 'self' 'unsafe-inline'", "connect-src 'self' data: blob:", "form-action 'self'", "base-uri 'self'", "frame-ancestors 'none'", "object-src 'none'"].join("; "),
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    ...(q.indexed ? {} : { "X-Robots-Tag": "noindex, nofollow" }),
  };
  if (url.pathname === "/robots.txt" && !q.indexed) {
    res.writeHead(200, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
    res.end(head ? "" : "User-agent: *\nDisallow: /\n");
    return;
  }
  const file = resolvePreview({ root: q.folder }, url.pathname);
  if (file === undefined) { ownPage(res, 404, "There is no page here", `<p class="soft">This address is not part of the site. <a href="/">Go to its front page</a>.</p>`, head); return; }
  sendFile(req, res, file, headers, (html) => withBadge(html, url.pathname), () => ownPage(res, 404, "There is no page here", "", head));
}
