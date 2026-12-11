import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Accounts } from "./accounts.js";
import { loadProjects } from "./config.js";
import { createLadderServer, type Space } from "./serve.js";
import { MAX_SITE_BYTES, siteNameProblem, Sites, withBadge } from "./sites.js";

/** Stands in for the ladder command line: makes a project the way the real one does, history and all. */
const FAKE_CLI = `
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const [cmd, ...rest] = process.argv.slice(2);
const home = process.env.LADDER_HOME, file = path.join(home, "projects.json");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const projects = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } };
if (cmd === "new") {
  const title = rest.filter((a) => !a.startsWith("--")).join(" "), name = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const dir = path.join(process.env.LADDER_PROJECTS_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body><h1>" + title + "</h1></body></html>");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "start"], { cwd: dir });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...projects(), [name]: { path: dir, verify: ["ladder:opens"], allowFree: true, managed: true } }));
  say({ type: "created", name });
} else if (cmd === "remove") {
  const all = projects(), gone = all[rest[1]];
  if (rest.includes("--delete-files")) fs.rmSync(gone.path, { recursive: true, force: true });
  delete all[rest[1]];
  fs.writeFileSync(file, JSON.stringify(all));
  say({ type: "removed", name: rest[1], deletedFiles: rest.includes("--delete-files") });
} else say({ type: "error", message: "unknown" });
`;

const DOMAIN = "sites.test";
let dir: string;
let server: Server;
let port: number;
let store: Accounts;
let sites: Sites;
let sent: { email: string; code: string }[];
let told: { subject: string; text: string }[];
let indexed = false;

const home = (id: string): string => join(dir, "people", id);
function start(): Promise<void> {
  store = new Accounts(":memory:", { freeDailyKobo: 10_000, freeDailyTotalKobo: 1_000_000 });
  sites = new Sites(":memory:", join(dir, "sites"));
  const space = (id: string): Space => ({ projects: () => loadProjects(join(home(id), "projects.json")), results: () => [], feedsDir: join(home(id), "feeds"), env: { LADDER_HOME: home(id), LADDER_PROJECTS_DIR: join(home(id), "projects") } });
  server = createLadderServer({
    host: "127.0.0.1", cli: { cmd: process.execPath, pre: [join(dir, "cli.cjs")] }, webRoot: dir,
    projects: () => ({}), results: () => [], onCode: () => undefined,
    accounts: { store, sendCode: async (email, code) => { sent.push({ email, code }); }, space, erase: (id) => rmSync(home(id), { recursive: true, force: true }), koboPerUsd: 200_000, sites: { store: sites, domain: DOMAIN, indexed, tell: async (subject, text) => { told.push({ subject, text }); } } },
  });
  return new Promise<void>((done) => server.listen(0, "127.0.0.1", () => { port = (server.address() as AddressInfo).port; done(); }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ladder-publish-"));
  writeFileSync(join(dir, "cli.cjs"), FAKE_CLI);
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
  sent = [];
  told = [];
  indexed = false;
  await start();
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  store.close();
  sites.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Answer { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; text: string }
/** One request, to the app or (with `host`) to a published site's address. */
function ask(path: string, o: { host?: string; method?: string; cookie?: string; json?: object; form?: string; from?: string } = {}): Promise<Answer> {
  return new Promise((done, fail) => {
    const body = o.json !== undefined ? JSON.stringify(o.json) : o.form;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (body !== undefined ? "POST" : "GET"), headers: { Host: o.host ?? `127.0.0.1:${port}`, ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}), ...(o.form !== undefined ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => { const all = Buffer.concat(chunks); done({ status: res.statusCode ?? 0, headers: res.headers, body: all, text: all.toString("utf8") }); });
    });
    req.on("error", fail);
    req.end(body);
  });
}
const visit = (name: string, path = "/", o: Parameters<typeof ask>[1] = {}): Promise<Answer> => ask(path, { ...o, host: `${name}.${DOMAIN}` });

async function signIn(email: string): Promise<string> {
  expect((await ask("/api/signin/start", { json: { email } })).status).toBe(200);
  const res = await ask("/api/signin/finish", { json: { email, code: sent.filter((m) => m.email === email).pop()?.code ?? "" } });
  expect(res.status).toBe(200);
  return String(res.headers["set-cookie"]).split(";")[0] ?? "";
}
async function make(cookie: string, title: string): Promise<{ name: string; path: string }> {
  const res = await ask("/api/new", { json: { title, allowFree: true }, cookie });
  expect(res.status).toBe(200);
  const name = (JSON.parse(res.text) as { name: string }).name;
  const id = store.bySession(cookie.split("=")[1] ?? "")?.id ?? "";
  return { name, path: join(home(id), "projects", name) };
}
function save(path: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) { mkdirSync(join(path, name, ".."), { recursive: true }); writeFileSync(join(path, name), content); }
  execFileSync("git", ["add", "-A", "-f"], { cwd: path });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "more"], { cwd: path });
}
const publish = (cookie: string, project: string, name?: string): Promise<Answer> => ask("/api/publish", { json: { project, ...(name !== undefined ? { name } : {}) }, cookie });
const siteOf = async (cookie: string, project: string): Promise<{ site: { name: string; url: string; upToDate: boolean; takenDown?: string } | null; canPublish: boolean }> => JSON.parse((await ask(`/api/site?project=${project}`, { cookie })).text) as { site: { name: string; url: string; upToDate: boolean; takenDown?: string } | null; canPublish: boolean };

describe("a site's name", () => {
  it("is small letters, numbers and dashes, of a sensible length", () => {
    for (const ok of ["mama-put", "abc", "site2", "ada-lovelace-portfolio", "glow-salon", "scuba-lagos"]) expect(siteNameProblem(ok), ok).toBeUndefined();
    for (const bad of ["", "ab", "Mama", "mama_put", "-mama", "mama-", "a.b", "a b", "x".repeat(33), "xn--80ak6aa92e", "ma--ma", "../etc"]) expect(siteNameProblem(bad), bad).toBeDefined();
  });

  it("cannot pass for the service, a bank or a well-known company", () => {
    for (const bad of ["www", "login", "admin", "ladder", "gtbank-verify", "my-bank", "opay-rewards", "paystack-checkout", "secure-login-ng", "first-bank", "firstbankng", "whats-app-support", "google-forms", "cbn-grant", "uba"]) expect(siteNameProblem(bad), bad).toBeDefined();
  });
});

describe("the report line", () => {
  it("goes at the foot of the page, and after everything when the page has no end", () => {
    expect(withBadge("<html><body><p>hi</p></body></html>", "/a b")).toMatch(/<p>hi<\/p><div [^>]*>Made with Ladder AI · <a href="\/_ladder\/report\?page=%2Fa%20b"[^>]*>Report this page<\/a><\/div><\/body><\/html>$/);
    expect(withBadge("<p>hi", "/")).toMatch(/^<p>hi<div .*Report this page<\/a><\/div>$/);
  });
});

describe("publishing a project", () => {
  it("puts its saved version at an address of its own, and says so to its owner", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Mama Put");
    expect(await siteOf(ada, p.name)).toEqual({ site: null, canPublish: true });
    const done = await publish(ada, p.name, "mama-put");
    expect(done.status).toBe(200);
    expect(JSON.parse(done.text)).toEqual({ site: { name: "mama-put", url: `http://mama-put.${DOMAIN}:${port}`, updatedAt: expect.any(Number) as number, upToDate: true } });
    const page = await visit("mama-put");
    expect(page.status).toBe(200);
    expect(page.text).toContain("<h1>Mama Put</h1>");
    expect(page.text).toContain("Report this page");
    expect((await siteOf(ada, p.name)).site?.upToDate).toBe(true);
    expect(JSON.parse((await ask("/api/me", { cookie: ada })).text)).toMatchObject({ sites: DOMAIN });
  });

  it("shows a copy: later work stays private until it is published again, and unsaved work never shows", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Shop");
    await publish(ada, p.name, "ada-shop");
    save(p.path, { "index.html": "<body>second</body>", "about.html": "<body>about</body>" });
    writeFileSync(join(p.path, "index.html"), "<body>half-finished</body>");
    expect((await visit("ada-shop")).text).toContain("<h1>Shop</h1>");
    expect((await visit("ada-shop", "/about.html")).status).toBe(404);
    expect((await siteOf(ada, p.name)).site?.upToDate).toBe(false);
    // Publishing again needs no name: it keeps the one it has.
    expect((await publish(ada, p.name)).status).toBe(200);
    expect((await visit("ada-shop")).text).toContain("second");
    expect((await visit("ada-shop")).text).not.toContain("half-finished");
    expect((await visit("ada-shop", "/about.html")).text).toContain("about");
  });

  it("leaves out keys, hidden files, source code and links that lead elsewhere", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Leaky");
    writeFileSync(join(dir, "outside.txt"), "the server's own secret");
    symlinkSync(join(dir, "outside.txt"), join(p.path, "peek.txt"));
    save(p.path, { ".env": "KEY=1", "server.key": "k", "notes.md": "private", "build.ts": "x", ".git-credentials": "t", "img/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>", "style.css": "body{}" });
    expect((await publish(ada, p.name, "leaky-site")).status).toBe(200);
    for (const gone of ["/.env", "/server.key", "/notes.md", "/build.ts", "/.git-credentials", "/peek.txt", "/.git/config", "/..%2f..%2fpeople.db", "/%2e%2e/outside.txt"]) expect((await visit("leaky-site", gone)).status, gone).toBe(404);
    for (const there of ["/style.css", "/img/logo.svg"]) expect((await visit("leaky-site", there)).status, there).toBe(200);
    for (const f of [".env", "server.key", "notes.md", "build.ts", "peek.txt"]) expect(existsSync(join(dir, "sites", "leaky-site", f)), f).toBe(false);
  });

  it("serves pages that may load from and send to nowhere but themselves, hidden from search until that is switched on", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Quiet");
    await publish(ada, p.name, "quiet-site");
    const page = await visit("quiet-site");
    const policy = String(page.headers["content-security-policy"]);
    for (const rule of ["default-src 'self' data: blob:", "connect-src 'self' data: blob:", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'self'"]) expect(policy).toContain(rule);
    expect(page.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(page.headers["x-content-type-options"]).toBe("nosniff");
    expect((await visit("quiet-site", "/robots.txt")).text).toBe("User-agent: *\nDisallow: /\n");
    // A form on the page that posts to the page gets nowhere: nothing here takes what a visitor types.
    expect((await visit("quiet-site", "/", { form: "password=hunter2" })).status).toBe(405);
  });

  it("lets search engines in once the operator says so", async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    store.close();
    sites.close();
    indexed = true;
    await start();
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Found");
    await publish(ada, p.name, "found-site");
    expect((await visit("found-site")).headers["x-robots-tag"]).toBeUndefined();
    expect((await visit("found-site", "/robots.txt")).status).toBe(404);
  });

  it("refuses a bad name, a taken name, a fourth site, a project with no front page and one that is too big", async () => {
    const ada = await signIn("ada@example.com");
    const ben = await signIn("ben@example.com");
    const first = await make(ada, "One");
    expect(JSON.parse((await publish(ada, first.name, "gtbank-login")).text)).toEqual({ error: expect.stringContaining("mistaken for a bank") as string });
    expect((await publish(ada, first.name)).status).toBe(400);
    expect((await publish(ada, first.name, "one-site")).status).toBe(200);
    const bens = await make(ben, "Ben");
    expect(JSON.parse((await publish(ben, bens.name, "one-site")).text)).toEqual({ error: "That name is taken. Choose another." });
    expect((await visit("one-site")).text).toContain("<h1>One</h1>");

    const bare = await make(ada, "Bare");
    execFileSync("git", ["rm", "-q", "index.html"], { cwd: bare.path });
    save(bare.path, { "other.html": "<p>x" });
    expect(JSON.parse((await publish(ada, bare.name, "bare-site")).text)).toEqual({ error: expect.stringContaining("no front page") as string });
    const big = await make(ada, "Big");
    save(big.path, { "video.mp4": Buffer.alloc(MAX_SITE_BYTES + 1, 1) });
    expect(JSON.parse((await publish(ada, big.name, "big-site")).text)).toEqual({ error: expect.stringContaining("20.0 MB") as string });
    expect((await visit("big-site")).status).toBe(404);

    expect((await publish(ada, (await make(ada, "Two")).name, "two-site")).status).toBe(200);
    expect((await publish(ada, (await make(ada, "Three")).name, "three-site")).status).toBe(200);
    expect(JSON.parse((await publish(ada, (await make(ada, "Four")).name, "four-site")).text)).toEqual({ error: expect.stringContaining("up to 3 sites") as string });
  });

  it("can move to another name, which frees the old one", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Mover");
    await publish(ada, p.name, "old-name");
    expect((await publish(ada, p.name, "new-name")).status).toBe(200);
    expect((await visit("new-name")).status).toBe(200);
    expect((await visit("old-name")).status).toBe(404);
    expect(existsSync(join(dir, "sites", "old-name"))).toBe(false);
  });
});

describe("a published site and the app", () => {
  it("share nothing: the site's address has no API and no app, and the app's address has no site", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Wall");
    await publish(ada, p.name, "wall-site");
    // Even with the owner's own cookie, the site's address answers as a site and nothing else.
    for (const path of ["/api/me", "/api/projects", "/app.js", `/api/download?project=${p.name}`]) {
      const res = await visit("wall-site", path, { cookie: ada });
      expect(res.status, path).toBe(404);
      expect(res.headers["content-type"], path).toContain("text/html");
    }
    expect((await visit("wall-site", "/api/unpublish", { json: { project: p.name }, cookie: ada })).status).toBe(405);
    expect((await siteOf(ada, p.name)).site?.name).toBe("wall-site");
    // Names that are not sites, and the bare domain, show nothing.
    expect((await visit("no-such-site")).status).toBe(404);
    expect((await ask("/", { host: DOMAIN })).status).toBe(404);
    expect((await ask("/", { host: `a.b.${DOMAIN}` })).status).toBe(404);
    expect((await ask("/", { host: `wall-site.${DOMAIN}.evil.example` })).status).toBe(403);
  });

  it("keeps one person's site out of another's hands", async () => {
    const ada = await signIn("ada@example.com");
    const ben = await signIn("ben@example.com");
    const p = await make(ada, "Mine");
    await publish(ada, p.name, "adas-site");
    await make(ben, "Mine");
    expect((await siteOf(ben, "mine")).site).toBeNull();
    expect((await ask("/api/unpublish", { json: { project: "mine" }, cookie: ben })).status).toBe(200);
    expect((await visit("adas-site")).status).toBe(200);
    expect((await ask("/api/site?project=mine")).status).toBe(401);
    expect((await ask("/api/publish", { json: { project: "mine", name: "x-site" } })).status).toBe(401);
  });

  it("tells the https proxy which names are real sites, so it fetches certificates for those alone", async () => {
    const ada = await signIn("ada@example.com");
    await publish(ada, (await make(ada, "Cert")).name, "cert-site");
    expect((await ask(`/api/site/known?domain=cert-site.${DOMAIN}`)).status).toBe(200);
    for (const no of [`other.${DOMAIN}`, DOMAIN, "cert-site.example.com", `a.cert-site.${DOMAIN}`, ""]) expect((await ask(`/api/site/known?domain=${no}`)).status, no).toBe(404);
  });
});

describe("taking a site off the internet", () => {
  it("happens when its owner unpublishes it, deletes its project or deletes their account", async () => {
    const ada = await signIn("ada@example.com");
    const a = await make(ada, "Aa");
    const b = await make(ada, "Bb");
    const c = await make(ada, "Cc");
    await publish(ada, a.name, "site-aa");
    await publish(ada, b.name, "site-bb");
    await publish(ada, c.name, "site-cc");
    expect((await ask("/api/unpublish", { json: { project: a.name }, cookie: ada })).status).toBe(200);
    expect((await visit("site-aa")).status).toBe(404);
    expect((await ask("/api/remove", { json: { project: b.name, confirm: b.name }, cookie: ada })).status).toBe(200);
    expect((await visit("site-bb")).status).toBe(404);
    expect((await visit("site-cc")).status).toBe(200);
    expect((await ask("/api/account/delete", { json: { email: "ada@example.com" }, cookie: ada })).status).toBe(200);
    expect((await visit("site-cc")).status).toBe(404);
    expect(sites.all()).toEqual([]);
    for (const n of ["site-aa", "site-bb", "site-cc"]) expect(existsSync(join(dir, "sites", n)), n).toBe(false);
    // The names are free again.
    const ben = await signIn("ben@example.com");
    expect((await publish(ben, (await make(ben, "Ben")).name, "site-aa")).status).toBe(200);
  });
});

describe("reporting a site", () => {
  const report = (name: string, form: string): Promise<Answer> => visit(name, "/_ladder/report", { form });

  it("is a form any visitor can send, kept for the operator and emailed once", async () => {
    const ada = await signIn("ada@example.com");
    await publish(ada, (await make(ada, "Bad")).name, "bad-site");
    const form = await visit("bad-site", "/_ladder/report?page=%2Fmenu.html");
    expect(form.status).toBe(200);
    expect(form.text).toContain('name="page" value="/menu.html"');
    expect(String(form.headers["content-security-policy"])).toContain("default-src 'none'");
    expect((await report("bad-site", "page=%2Fmenu.html&reason=details&detail=It+asks+for+my+ATM+PIN")).status).toBe(200);
    expect((await report("bad-site", "page=%2F&reason=scam&detail=")).status).toBe(200);
    expect(sites.reports()).toMatchObject([{ site: "bad-site", page: "/menu.html", reason: "details", detail: "It asks for my ATM PIN", open: true }, { site: "bad-site", reason: "scam" }]);
    // The second report within the hour waits to be read; it does not send a second message.
    expect(told).toHaveLength(1);
    expect(told[0]?.subject).toBe("Report: bad-site");
    expect(told[0]?.text).toContain("It asks for my ATM PIN");
    expect(told[0]?.text).toContain("ladder takedown bad-site");
  });

  it("turns away a report with no reason, and more than a few from one place", async () => {
    const ada = await signIn("ada@example.com");
    await publish(ada, (await make(ada, "Busy")).name, "busy-site");
    expect((await report("busy-site", "page=%2F&detail=just+words")).status).toBe(429);
    expect((await report("busy-site", "page=%2F&reason=made-up")).status).toBe(429);
    expect((await report("no-such-site", "reason=scam")).status).toBe(404);
    for (let i = 0; i < 5; i++) expect((await report("busy-site", "reason=other")).status).toBe(200);
    expect((await report("busy-site", "reason=other")).status).toBe(429);
    expect(sites.reports()).toHaveLength(5);
  });

  it("escapes what the address says the page was", async () => {
    const ada = await signIn("ada@example.com");
    await publish(ada, (await make(ada, "Esc")).name, "esc-site");
    const form = await visit("esc-site", `/_ladder/report?page=${encodeURIComponent('"><script>alert(1)</script>')}`);
    expect(form.text).not.toContain("<script>");
  });
});

describe("the operator taking a site down", () => {
  it("removes it from the internet at once, tells its owner why, and stops them publishing until it is put back", async () => {
    const ada = await signIn("ada@example.com");
    const p = await make(ada, "Fake");
    const other = await make(ada, "Other");
    await publish(ada, p.name, "fake-site");
    await visit("fake-site", "/_ladder/report", { form: "reason=pretending" });
    expect(sites.takeDown("fake-site", "It copies a bank's sign-in page.")).toBe(true);
    expect(sites.reports()).toEqual([]);
    const gone = await visit("fake-site");
    expect(gone.status).toBe(410);
    expect(gone.text).not.toContain("<h1>Fake</h1>");
    expect((await visit("fake-site", "/index.html")).status).toBe(410);
    expect((await siteOf(ada, p.name)).site).toMatchObject({ name: "fake-site", takenDown: "It copies a bank's sign-in page." });
    expect((await publish(ada, p.name)).status).toBe(400);
    expect(JSON.parse((await publish(ada, other.name, "other-site")).text)).toEqual({ error: expect.stringContaining("taken down") as string });
    expect((await ask("/api/unpublish", { json: { project: p.name }, cookie: ada })).status).toBe(400);
    // Deleting the project does not free the name or lift the stop.
    expect((await ask("/api/remove", { json: { project: p.name, confirm: p.name }, cookie: ada })).status).toBe(200);
    expect((await visit("fake-site")).status).toBe(410);
    expect((await publish(ada, other.name, "other-site")).status).toBe(400);
    const ben = await signIn("ben@example.com");
    expect((await publish(ben, (await make(ben, "Ben")).name, "fake-site")).status).toBe(400);
    expect(sites.takeDown("never-was", "x")).toBe(false);
    expect(sites.putBack("fake-site")).toBe(true);
    expect((await publish(ada, other.name, "other-site")).status).toBe(200);
  });
});

describe("downloading a project", () => {
  it("gives its owner a zip of the saved version, and nobody else anything", async () => {
    const ada = await signIn("ada@example.com");
    const ben = await signIn("ben@example.com");
    const p = await make(ada, "Take Away");
    save(p.path, { "img/dot.png": Buffer.from([0, 1, 2, 3, 255]), "notes.md": "ünïcode ✓", "empty.txt": "" });
    writeFileSync(join(p.path, "unsaved.txt"), "not yet");
    const zip = await ask(`/api/download?project=${p.name}`, { cookie: ada });
    expect(zip.status).toBe(200);
    expect(zip.headers["content-type"]).toBe("application/zip");
    expect(zip.headers["content-disposition"]).toBe('attachment; filename="take-away.zip"');
    const out = join(dir, "unzipped");
    writeFileSync(join(dir, "p.zip"), zip.body);
    execFileSync("unzip", ["-q", join(dir, "p.zip"), "-d", out]);
    expect(readFileSync(join(out, "index.html"), "utf8")).toContain("<h1>Take Away</h1>");
    expect(readFileSync(join(out, "notes.md"), "utf8")).toBe("ünïcode ✓");
    expect([...readFileSync(join(out, "img/dot.png"))]).toEqual([0, 1, 2, 3, 255]);
    expect(readFileSync(join(out, "empty.txt"), "utf8")).toBe("");
    expect(existsSync(join(out, "unsaved.txt"))).toBe(false);
    expect(existsSync(join(out, ".git"))).toBe(false);
    expect((await ask(`/api/download?project=${p.name}`, { cookie: ben })).status).toBe(404);
    expect((await ask(`/api/download?project=${p.name}`)).status).toBe(401);
  });
});

describe("downloading everything", () => {
  it("gives a person their projects, conversations, tasks and payments in one zip, and nobody else's", async () => {
    const ada = await signIn("ada@example.com");
    const ben = await signIn("ben@example.com");
    const p = await make(ada, "Shop");
    await make(ben, "Bens Secret");
    const id = store.bySession(ada.split("=")[1] ?? "")?.id ?? "";
    store.topUp(id, 5000, "gift", "Welcome");
    mkdirSync(join(home(id), "feeds"), { recursive: true });
    writeFileSync(join(home(id), "feeds", `${p.name}.json`), JSON.stringify([{ id: "t1", mode: "ask", task: "What is on the menu?", status: "answered", text: "Jollof." }]));
    const zip = await ask("/api/export", { cookie: ada });
    expect(zip.status).toBe(200);
    expect(zip.headers["content-disposition"]).toBe('attachment; filename="ladder-ai-everything.zip"');
    const out = join(dir, "all");
    writeFileSync(join(dir, "all.zip"), zip.body);
    execFileSync("unzip", ["-q", join(dir, "all.zip"), "-d", out]);
    expect(JSON.parse(readFileSync(join(out, "account.json"), "utf8"))).toMatchObject({ email: "ada@example.com", currency: "NGN", paidBalance: 50, payments: [{ amount: 50, kind: "topup", note: "Welcome" }] });
    expect(readFileSync(join(out, "projects", p.name, "index.html"), "utf8")).toContain("<h1>Shop</h1>");
    expect(readFileSync(join(out, "conversations", `${p.name}.json`), "utf8")).toContain("What is on the menu?");
    expect(JSON.parse(readFileSync(join(out, "tasks.json"), "utf8"))).toEqual([]);
    expect(existsSync(join(out, "projects", "bens-secret"))).toBe(false);
    expect((await ask("/api/export")).status).toBe(401);
  });
});

describe("old reports", () => {
  it("are deleted once they are older than the time they are kept for", () => {
    let now = Date.UTC(2026, 0, 1);
    const s = new Sites(":memory:", join(dir, "clock-sites"), () => now);
    try {
      (s as unknown as { db: { exec: (sql: string) => void } }).db.exec("INSERT INTO sites (name, account_id, project, version, published_at, updated_at, bytes) VALUES ('old-site', 'a', 'p', 'v', 0, 0, 0)");
      expect(s.report("old-site", "/", "scam", "first")).toBe(true);
      now += 300 * 86_400_000;
      expect(s.report("old-site", "/", "other", "second")).toBe(true);
      now += 100 * 86_400_000;
      expect(s.dropOldReports(365)).toBe(1);
      expect(s.reports(true)).toMatchObject([{ detail: "second" }]);
    } finally {
      s.close();
    }
  });
});
