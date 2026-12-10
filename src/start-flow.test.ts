import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseProjects } from "./config.js";
import { detectChecks } from "./detect.js";
import { askQuestion, buildPrompt, listResults, pathsUnder, runTask, type Paths, type RunEvent, type SavedResult, type TaskInput } from "./engine.js";
import { OPENS_CHECK } from "./pagecheck.js";
import { sandboxAvailable } from "./sandbox.js";
import { findDrawings, keepPictures } from "./pictures.js";
import { createLadderServer } from "./serve.js";
import { createProject } from "./starter.js";
import type { Config, ModelInfo } from "./types.js";

/** Stands in for OpenCode: what it writes is chosen by the model's name. */
const FAKE_AGENT = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
const kind = a[a.indexOf("-m") + 1].split("/")[1], dir = a[a.indexOf("--dir") + 1], prompt = a[a.length - 1];
const write = (s) => fs.writeFileSync(path.join(dir, "index.html"), "<!DOCTYPE html><html><head><title>x</title></head><body><h1>Shop</h1>" + s + "</body></html>");
console.log(JSON.stringify({ type: "step_finish", part: { tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }));
if (kind === "good") write("<p>Open daily</p>");
if (kind === "learns") write(prompt.includes('links to "menu.html"') ? "<p>fixed</p>" : '<a href="menu.html">Menu</a>');
if (kind === "careless") write('<img src="gone.png">');
if (kind === "wrecker") fs.rmSync(path.join(dir, "index.html"));
if (kind === "shell") { const cfg = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8")); write("<p>" + Object.keys(cfg.permission.bash).join(",") + "</p>"); }
console.log(JSON.stringify({ type: "text", part: { text: "done" } }));
`;

let root: string;
let paths: Paths;
let project: string;
let bin: string;
const browserBefore = process.env.LADDER_BROWSER;

beforeEach(async () => {
  process.env.LADDER_BROWSER = "off"; // Opening pages for real is covered in pagecheck.test.ts; here it would only be slow.
  root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-flow-")));
  paths = pathsUnder(join(root, "home"));
  bin = join(root, "agent.js");
  writeFileSync(bin, FAKE_AGENT);
  chmodSync(bin, 0o755);
  project = (await createProject("Shop", join(root, "projects"), () => false)).path;
});
afterEach(() => {
  if (browserBefore === undefined) delete process.env.LADDER_BROWSER;
  else process.env.LADDER_BROWSER = browserBefore;
  rmSync(root, { recursive: true, force: true });
});

function input(kinds: string[], over: Partial<TaskInput> = {}): TaskInput {
  const config: Config = {
    budget: { perTaskUsd: 1, perDayUsd: 5 }, openRouterFreeDailyRequests: 1000, attemptTimeoutMinutes: 0.5, verifyTimeoutMinutes: 0.5, roundsPerModel: 2, modelsPerTier: 99,
    sandbox: sandboxAvailable() ? "on" : "off", sandboxAllowRead: [], endpoints: [], ladder: [{ name: "t", models: kinds.map((k) => `stub/${k}`) }],
  };
  const catalog = kinds.map((k): ModelInfo => ({ id: `stub/${k}`, provider: "opencode", free: true, inputUsdPerM: 0, outputUsdPerM: 0, context: 1_000_000, tools: true, usable: true }));
  return { config, projectName: "shop", project: { path: project, verify: [OPENS_CHECK], allowFree: true, managed: true }, task: "make a shop page", catalog, paths, opencodeBin: bin, log: () => undefined, ...over };
}
const outcomes = (r: { attempts: { outcome: string }[] }): string[] => r.attempts.map((a) => a.outcome);

describe("a project with no tests", () => {
  it("accepts a page that works, and says how it was checked", async () => {
    const events: RunEvent[] = [];
    const r = await runTask(input(["good"], { onEvent: (e) => events.push(e) }));
    expect(outcomes(r)).toEqual(["passed"]);
    expect(r.saved).toMatchObject({ checkedBy: "files", files: [{ path: "index.html", status: "modified" }] });
    expect(r.saved?.picturePath).toBeUndefined();
    expect(events.some((e) => e.type === "baseline")).toBe(false);
  });

  it("shows a model what is wrong with its page and lets it put it right", async () => {
    expect(outcomes(await runTask(input(["learns"])))).toEqual(["passed"]);
  });

  it("moves on from a model that leaves the page broken, or removes it", async () => {
    const r = await runTask(input(["careless", "wrecker", "good"]));
    expect(outcomes(r)).toEqual(["failed", "failed", "passed"]);
  });

  it("does not blame a model for what was already broken", async () => {
    writeFileSync(join(project, "old.html"), '<!DOCTYPE html><p>x</p><img src="missing.png">');
    execFileSync("git", ["-C", project, "add", "-A"]);
    execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "old"]);
    expect(outcomes(await runTask(input(["good"])))).toEqual(["passed"]);
  });

  it("gives the model no commands to run", async () => {
    const r = await runTask(input(["shell"]));
    expect(readFileSync(join(r.saved?.afterDir ?? "", "index.html"), "utf8")).toContain("<p>*</p>");
  });

  it("tells the model about pages rather than tests", () => {
    expect(buildPrompt("x", [OPENS_CHECK])).toMatch(/plain website/);
    expect(buildPrompt("x", [OPENS_CHECK])).not.toMatch(/ladder:opens|commands must pass|tests/);
    expect(buildPrompt("x", ["npm test"])).not.toMatch(/plain website/);
    expect(buildPrompt("x", [OPENS_CHECK], { command: OPENS_CHECK, output: "- bad" })).toMatch(/opened in a browser, these problems were found:\n\n- bad/);
  });
});

describe("asking for a drawing", () => {
  it("moves on from a model that draws nothing usable", async () => {
    const draw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><circle r="1"/></svg>`;
    writeFileSync(bin, `#!/usr/bin/env node
const a = process.argv.slice(2); const kind = a[a.indexOf("-m") + 1].split("/")[1], prompt = a[a.length - 1];
console.log(JSON.stringify({ type: "step_finish", part: { tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }));
console.log(JSON.stringify({ type: "text", part: { text: kind === "draws" && prompt === "draw a pot" ? ${JSON.stringify(draw)} : "Sorry, I only write." } }));
`);
    const r = await askQuestion({ ...input(["talks", "draws"]), prompt: "draw a pot", refuse: (reply) => (findDrawings(reply).drawings.length > 0 ? undefined : "nothing drawn") });
    expect(r).toMatchObject({ answered: true, model: "stub/draws", text: draw });
    expect(outcomes(r)).toEqual(["error", "answered"]);
  });
});

describe("working out how to check a folder", () => {
  const folder = (files: Record<string, string>): string => {
    const d = mkdtempSync(join(root, "f-"));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text);
    return d;
  };
  const pkg = (scripts: object): string => JSON.stringify({ scripts });
  it("takes a folder of pages, or an empty one", () => {
    expect(detectChecks(folder({ "index.html": "x" })).verify).toEqual([OPENS_CHECK]);
    expect(detectChecks(folder({})).verify).toEqual([OPENS_CHECK]);
    expect(detectChecks(folder({ "main.c": "x" })).verify).toEqual([]);
  });
  it("prefers a project's own tests, then its build, then its pages", () => {
    expect(detectChecks(folder({ "package.json": pkg({ test: "vitest", build: "vite build" }), "index.html": "x" })).verify).toEqual(["npm test"]);
    expect(detectChecks(folder({ "package.json": pkg({ build: "vite build" }), "index.html": "x" })).verify).toEqual(["npm run build"]);
    expect(detectChecks(folder({ "package.json": pkg({}), "index.html": "x" })).verify).toEqual([OPENS_CHECK]);
    expect(detectChecks(folder({ "package.json": pkg({}) })).verify).toEqual([]);
  });
  it("remembers which projects ladder looks after", () => {
    const p = { path: "/x", verify: [OPENS_CHECK], allowFree: true };
    expect(parseProjects({ a: { ...p, managed: true }, b: p })).toMatchObject({ a: { managed: true } });
    expect(parseProjects({ b: p }).b).not.toHaveProperty("managed");
  });
});

describe("seeing it in the web app", () => {
  let server: Server;
  let base: string;
  let cookie: string;
  let calls: string[][];
  const get = (path: string, signedIn = true): Promise<Response> => fetch(base + path, { headers: signedIn ? { Cookie: cookie } : {} });

  beforeEach(async () => {
    await runTask(input(["good"]));
    let code = "";
    calls = [];
    writeFileSync(join(root, "cli.mjs"), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(join(root, "calls"))}, JSON.stringify(process.argv.slice(2)) + "\\n"); console.log(JSON.stringify({ type: "created", name: "new-one" }));`);
    server = createLadderServer({
      host: "127.0.0.1", cli: { cmd: process.execPath, pre: [join(root, "cli.mjs")] }, webRoot: root, onCode: (c) => { code = c; },
      projects: () => ({ shop: { path: project, verify: [OPENS_CHECK], allowFree: true, managed: true }, tested: { path: project, verify: ["npm test"], allowFree: true } }),
      results: (name) => listResults(paths, name),
      picturesDir: join(root, "pictures"),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });
  afterEach(() => { server.closeAllConnections(); server.close(); });
  const result = (): SavedResult => { const r = listResults(paths, "shop")[0]; if (!r) throw new Error("expected a result"); return r; };

  it("shows the project as it is, and as a change would make it", async () => {
    const now = (await (await get("/api/preview?project=shop")).json()) as { path: string };
    const then = (await (await get(`/api/preview?project=shop&run=${result().runId}`)).json()) as { path: string };
    expect(now.path).toMatch(/^\/preview\/[0-9a-f]{48}\/$/);
    expect(then.path).not.toBe(now.path);
    // No session: a previewed page has none to send. Knowing the address is what counts.
    expect(await (await get(now.path, false)).text()).toContain("Your project starts here");
    expect(await (await get(then.path, false)).text()).toContain("Open daily");
    expect((await get(`${then.path}style.css`, false)).headers.get("content-type")).toContain("text/css");
    const policy = (await get(now.path, false)).headers.get("content-security-policy") ?? "";
    expect(policy).toContain(`default-src ${base}${now.path} data: blob:`);
    expect(policy).toContain(`frame-ancestors ${base}`);
  });

  it("gives addresses only to paired devices, and none for what cannot be shown", async () => {
    expect((await get("/api/preview?project=shop", false)).status).toBe(401);
    expect((await get("/api/picture?project=shop&run=x", false)).status).toBe(401);
    expect((await get("/api/preview?project=tested")).status).toBe(404);
    expect((await get("/api/preview?project=shop&run=nope")).status).toBe(404);
    expect((await get("/api/picture?project=shop&run=nope")).status).toBe(404);
    expect((await get(`/preview/${"0".repeat(48)}/`)).status).toBe(404);
    const { path } = (await (await get("/api/preview?project=shop")).json()) as { path: string };
    for (const bad of [".git/config", ".gitignore", "%2e%2e/%2e%2e/agent.js", "..%2fagent.js"]) expect((await get(path + bad, false)).status, bad).toBe(404);
  });

  it("shows pictures to choose from, and takes one", async () => {
    const { id } = keepPictures(join(root, "pictures"), "shop", "a pot", [{ ext: "svg", data: Buffer.from("<svg/>") }], new Date());
    const shown = await get(`/api/option?project=shop&id=${id}&n=1`);
    expect([shown.status, shown.headers.get("content-type"), await shown.text()]).toEqual([200, "image/svg+xml", "<svg/>"]);
    // Opened on its own a drawing is a page, so it is one that may do nothing.
    expect(shown.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
    for (const q of [`project=shop&id=${id}&n=2`, "project=shop&id=../x&n=1", `project=tested&id=${id}&n=1`]) expect((await get(`/api/option?${q}`)).status, q).toBe(404);
    expect((await get(`/api/option?project=shop&id=${id}&n=1`, false)).status).toBe(401);

    const use = (body: object): Promise<Response> => fetch(`${base}/api/use-picture`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ project: "shop", ...body }) });
    for (const bad of [{ id }, { id, n: "1" }, { id, n: 0 }, { id, n: 1.5 }, { id: "../x", n: 1 }, { n: 1 }]) expect((await use(bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await use({ id, n: 1 })).status).toBe(200);
    const made = await fetch(`${base}/api/run`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ project: "shop", mode: "picture", task: "a pot", photo: true }) });
    expect(made.status).toBe(200);
    for (let i = 0; i < 50 && readFileSync(join(root, "calls"), "utf8").trim().split("\n").length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls).toEqual([["use-picture", "--json", "shop", "--id", id, "--pick", "1"], ["picture", "--json", "shop", "a pot", "--photo"]]);
  });

  it("starts a project by name, and refuses what is not one", async () => {
    const start = (body: object, headers = {}): Promise<Response> => fetch(`${base}/api/new`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, ...headers }, body: JSON.stringify(body) });
    expect(await (await start({ title: "  New one ", allowFree: true })).json()).toEqual({ name: "new-one" });
    for (const title of ["", "   ", "-x", "--allow-free", "x".repeat(81), 5]) expect((await start({ title })).status, String(title)).toBe(400);
    expect((await start({ title: "x" }, { Cookie: "" })).status).toBe(401);
    expect((await start({ title: "x" }, { Origin: "null" })).status).toBe(403);
    calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls).toEqual([["new", "--json", "New one", "--allow-free"]]);
  });
});

it("leaves nothing in the project folder but the project", async () => {
  await runTask(input(["good"]));
  expect(execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
  expect(existsSync(join(project, "index.html"))).toBe(true);

});
