import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SavedResult } from "./engine.js";
import { allowedHosts, createLadderServer, newPairingCode } from "./serve.js";

/** Stands in for the ladder command line: answers the way the real one does, without running a model. */
const FAKE_CLI = `
const [cmd] = process.argv.slice(2);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (cmd === "status") say({ type: "status", pending: [], keySet: true });
else if (cmd === "ask" && process.argv.includes("slow")) setTimeout(() => say({ type: "answer", text: "slow one done", answered: true, spentUsd: 0 }), 600);
else if (cmd === "ask") { say({ type: "plan", candidates: [] }); say({ type: "answer", text: "argv=" + JSON.stringify(process.argv.slice(2)), answered: true, spentUsd: 0 }); }
else if (cmd === "run") say({ type: "result", passed: true, spentUsd: 0, saved: { runId: "r1", project: "demo", task: "t", model: "m", costUsd: 0, seconds: 1, at: "now", files: [], alteredTests: [], alteredCheckConfig: [], applied: false, patchPath: "/secret/place/r1.patch" } });
else if (cmd === "apply") say({ type: "applied", runId: "r1" });
else say({ type: "error", message: "unknown" });
`;

let dir: string;
let server: Server;
let base: string;
let codes: string[];
let two = false;

function start(): Promise<void> {
  const saved = { runId: "r1", project: "demo", patchPath: join(dir, "r1.patch") } as SavedResult;
  server = createLadderServer({
    host: "127.0.0.1",
    cli: { cmd: process.execPath, pre: [join(dir, "cli.mjs")] },
    webRoot: dir,
    projects: () => ({ demo: { path: dir, verify: ["npm test"], allowFree: false }, ...(two ? { other: { path: dir, verify: ["npm test"], allowFree: false } } : {}) }),
    results: () => [saved],
    sessionFile: join(dir, "sessions.json"),
    feedsDir: join(dir, "feeds"),
    onCode: (c) => codes.push(c),
  });
  return new Promise<void>((done) => server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); }));
}
const stop = (): Promise<unknown> => { server.closeAllConnections(); return new Promise((done) => server.close(done)); };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ladder-serve-"));
  writeFileSync(join(dir, "cli.mjs"), FAKE_CLI);
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
  writeFileSync(join(dir, "r1.patch"), "diff --git a/x b/x\n+hello\n");
  codes = [];
  await start();
});

afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: object, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

async function pair(): Promise<string> {
  const res = await post("/api/pair", { code: codes[codes.length - 1] });
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

interface Turn { mode: string; task: string; status: string; stage: string; text: string; result?: Record<string, unknown> }
async function settledTurn(headers: Record<string, string>, project = "demo"): Promise<Turn> {
  for (let i = 0; i < 100; i++) {
    const feed = (await (await fetch(`${base}/api/feed?project=${project}`, { headers })).json()) as { turns: Turn[] };
    const last = feed.turns[feed.turns.length - 1];
    if (last && last.status !== "working") return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the run never finished");
}

describe("ladder serve", () => {
  it("makes pairing codes without look-alike characters", () => {
    expect(newPairingCode()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });

  it("answers only to the names it was started under", async () => {
    expect(allowedHosts("127.0.0.1").has("evil.example")).toBe(false);
    // What a rebinding attack looks like from here: the right address, the wrong name.
    const status = await new Promise<number>((done, fail) => {
      request(base + "/api/me", { headers: { Host: "evil.example" } }, (res) => { res.resume(); done(res.statusCode ?? 0); }).on("error", fail).end();
    });
    expect(status).toBe(403);
  });

  it("gives nothing but the pairing screen without a session", async () => {
    expect((await fetch(base + "/api/projects")).status).toBe(401);
    expect((await fetch(base + "/api/status?project=demo")).status).toBe(401);
    expect((await post("/api/run", { project: "demo", task: "x" })).status).toBe(401);
    expect((await post("/api/apply", { project: "demo", run: "r1" })).status).toBe(401);
    expect(await (await fetch(base + "/api/me")).json()).toEqual({ paired: false });
    expect((await fetch(base + "/")).status).toBe(200);
  });

  it("replaces the code after five wrong guesses, and after each use", async () => {
    const first = codes[0];
    for (let i = 0; i < 5; i++) expect((await post("/api/pair", { code: "WRONG123" })).status).toBe(401);
    expect(codes.length).toBe(2);
    expect((await post("/api/pair", { code: first })).status).toBe(401);
    const used = codes[codes.length - 1];
    await pair();
    expect((await post("/api/pair", { code: used })).status).toBe(401);
  });

  it("gives a session cookie scripts cannot read and other sites cannot send", async () => {
    const res = await post("/api/pair", { code: codes[0] });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
  });

  it("refuses changes sent from another site or as a plain form", async () => {
    const cookie = await pair();
    expect((await post("/api/apply", { project: "demo", run: "r1" }, { Cookie: cookie, Origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/api/apply", { project: "demo", run: "r1" }, { Cookie: cookie, Origin: "null" })).status).toBe(403);
    const form = await fetch(base + "/api/apply", { method: "POST", headers: { Cookie: cookie, "Content-Type": "text/plain" }, body: "{}" });
    expect(form.status).toBe(403);
    expect((await post("/api/apply", { project: "demo", run: "r1" }, { Cookie: cookie, Origin: base })).status).toBe(200);
  });

  it("serves only its own few files, with a policy that forbids outside scripts", async () => {
    const page = await fetch(base + "/");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect((await fetch(base + "/cli.mjs")).status).toBe(404);
    expect((await fetch(base + "/..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
  });

  it("lists projects without saying where they are on disk", async () => {
    const cookie = await pair();
    const text = await (await fetch(base + "/api/projects", { headers: { Cookie: cookie } })).text();
    expect(JSON.parse(text)).toEqual({ chat: true, projects: [{ name: "demo", title: "demo", allowFree: false, verify: ["npm test"], preview: false, managed: false }] });
    expect(text).not.toContain(dir);
  });

  it("runs a task, hands over its events, and keeps task text from becoming options", async () => {
    const cookie = await pair();
    const headers = { Cookie: cookie };
    await post("/api/run", { project: "demo", mode: "ask", task: "--config /etc/passwd", thread: "ignored" }, headers);
    const turn = await settledTurn(headers);
    expect(turn).toMatchObject({ mode: "ask", task: "--config /etc/passwd", status: "done", stage: "" });
    // The project name sits between the options and the task, so the task is plain text to the command.
    expect(JSON.parse(turn.text.slice("argv=".length))).toEqual(["ask", "--json", "--thread", "web-demo", "demo", "--config /etc/passwd"]);
  });

  it("leaves local folders out of results, and returns a saved change on request", async () => {
    const cookie = await pair();
    const headers = { Cookie: cookie };
    await post("/api/run", { project: "demo", mode: "run", task: "do it" }, headers);
    const turn = await settledTurn(headers);
    expect(turn.result).toMatchObject({ runId: "r1", state: "waiting" });
    expect(JSON.stringify(turn)).not.toContain("/secret/place");
    const diff = (await (await fetch(`${base}/api/diff?project=demo&run=r1`, { headers })).json()) as { patch: string };
    expect(diff.patch).toContain("+hello");
    expect((await fetch(`${base}/api/diff?project=demo&run=other`, { headers })).status).toBe(404);
    expect((await post("/api/run", { project: "nope", task: "x" }, headers)).status).toBe(404);
    expect((await post("/api/run", { project: "demo", task: "   " }, headers)).status).toBe(400);
  });

  it("keeps the conversation itself, across a restart, and signs a device out on request", async () => {
    const cookie = await pair();
    const headers = { Cookie: cookie };
    await post("/api/run", { project: "demo", mode: "ask", task: "hello" }, headers);
    await settledTurn(headers);
    await stop();
    await start();
    const feed = (await (await fetch(`${base}/api/feed?project=demo`, { headers })).json()) as { turns: { task: string }[]; working: boolean };
    expect(feed.turns.map((t) => t.task)).toEqual(["hello"]);
    expect(feed.working).toBe(false);
    if (process.platform !== "win32") expect(statSync(join(dir, "feeds", "demo.json")).mode & 0o077).toBe(0);
    expect((await fetch(`${base}/api/feed?project=nope`, { headers })).status).toBe(404);
    expect((await post("/api/unpair", {}, headers)).headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await fetch(`${base}/api/feed?project=demo`, { headers })).status).toBe(401);
  });

  it("works on one task at a time, keeps the rest in line, and lets a waiting one be withdrawn", async () => {
    await stop();
    two = true;
    await start();
    try {
      const headers = { Cookie: await pair() };
      const last = async (project: string): Promise<Turn> => { const f = (await (await fetch(`${base}/api/feed?project=${project}`, { headers })).json()) as { turns: Turn[]; working: boolean }; const t = f.turns[f.turns.length - 1]; if (!t) throw new Error("no turn"); return t; };
      expect((await post("/api/run", { project: "demo", mode: "ask", task: "slow" }, headers)).status).toBe(200);
      expect((await post("/api/run", { project: "other", mode: "ask", task: "quick" }, headers)).status).toBe(200);
      expect((await post("/api/run", { project: "demo", mode: "ask", task: "again" }, headers)).status).toBe(409);
      expect(await last("other")).toMatchObject({ status: "working", stage: "Next in line" });
      // Withdrawn before it started: it never runs, and says so.
      await post("/api/stop", { project: "other" }, headers);
      expect((await last("other")).status).toBe("stopped");
      expect((await post("/api/run", { project: "other", mode: "ask", task: "quick again" }, headers)).status).toBe(200);
      expect((await settledTurn(headers)).text).toBe("slow one done");
      const after = await settledTurn(headers, "other");
      expect(after).toMatchObject({ task: "quick again", status: "done" });
      expect(after.text).toContain('"quick again"');
    } finally {
      two = false;
    }
  });

  it("survives a request whose address cannot be parsed", async () => {
    const port = Number(new URL(base).port);
    const reply = await new Promise<string>((done, fail) => {
      const sock = connect(port, "127.0.0.1", () => sock.write("GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
      let got = "";
      sock.on("data", (c: Buffer) => { got += c.toString(); });
      sock.on("close", () => done(got));
      sock.on("error", fail);
    });
    expect(reply.startsWith("HTTP/1.1 400")).toBe(true);
    expect((await fetch(base + "/api/me")).status).toBe(200);
  });

  it("treats another port on the same computer as another site", async () => {
    const cookie = await pair();
    const res = await post("/api/stop", {}, { Cookie: cookie, Origin: "http://127.0.0.1:1" });
    expect(res.status).toBe(403);
  });

  it("calls unreadable input the caller's mistake, not its own failure", async () => {
    const cookie = await pair();
    const res = await fetch(base + "/api/stop", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: "{oops" });
    expect(res.status).toBe(400);
  });

  it("remembers a paired device across a restart, without keeping its token", async () => {
    const cookie = await pair();
    const file = join(dir, "sessions.json");
    expect(readFileSync(file, "utf8")).not.toContain(cookie.split("=")[1]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    await stop();
    await start();
    expect((await fetch(base + "/api/projects", { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await fetch(base + "/api/projects", { headers: { Cookie: "ladder_session=made-up" } })).status).toBe(401);
  });
});
