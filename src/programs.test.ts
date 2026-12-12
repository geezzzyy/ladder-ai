import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Accounts } from "./accounts.js";
import { loadProjects } from "./config.js";
import { buildPrompt } from "./engine.js";
import { PROGRAMS } from "./kinds.js";
import { sandboxAvailable } from "./sandbox.js";
import { createLadderServer, type Space } from "./serve.js";
import { createProject } from "./starter.js";

/**
 * Projects that are programs, through the real command line and the real
 * server: what is started must already run and already pass its own test, or
 * the first task a person gives would fail for a reason that is not theirs.
 */
const HERE = join(__dirname, "..");
const has = (bin: string): boolean => { try { execFileSync(bin, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
const PYTHON = has("python3");

let dir: string;
let server: Server;
let base: string;
let store: Accounts;
let sent: { email: string; code: string }[];

beforeAll(() => { execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: HERE }); }, 180_000);

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ladder-programs-")));
  sent = [];
  // The same rules as anywhere else, except that where no sandbox can be started (inside another one, say) the run is not refused.
  const config = { ...(JSON.parse(readFileSync(join(HERE, "ladder.config.json"), "utf8")) as object), sandbox: sandboxAvailable() ? "on" : "off" };
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
  store = new Accounts(":memory:", { freeDailyKobo: 10_000, freeDailyTotalKobo: 1_000_000 });
  const space = (id: string): Space => {
    const home = join(dir, "people", id);
    return { projects: () => loadProjects(join(home, "projects.json")), results: () => [], feedsDir: join(home, "feeds"), env: { LADDER_HOME: home, LADDER_PROJECTS_DIR: join(home, "projects"), LADDER_CONFIG: join(dir, "config.json") } };
  };
  server = createLadderServer({
    host: "127.0.0.1", cli: { cmd: process.execPath, pre: [join(HERE, "dist", "cli.js")] }, webRoot: dir, jobs: 2,
    projects: () => ({}), results: () => [], onCode: () => undefined,
    accounts: { store, sendCode: async (email, code) => { sent.push({ email, code }); }, space, erase: () => undefined, koboPerUsd: 200_000 },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); }));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: object, cookie: string): Promise<Response> =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
const get = async (path: string, cookie: string): Promise<Record<string, unknown>> => (await (await fetch(base + path, { headers: { Cookie: cookie } })).json()) as Record<string, unknown>;
async function signIn(email: string): Promise<string> {
  await fetch(base + "/api/signin/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
  const res = await fetch(base + "/api/signin/finish", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, code: sent.pop()?.code ?? "" }) });
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}
/** Saves a new version of a program, the way a kept change does. */
function save(cookie: string, name: string, file: string, text: string): void {
  const path = join(dir, "people", store.bySession(cookie.slice("ladder_session=".length))?.id ?? "", "projects", name);
  writeFileSync(join(path, file), text);
  execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-am", "change"]);
}

describe("a new program", () => {
  it.runIf(PYTHON)("in Python already runs, and already passes its own test", async () => {
    const made = await createProject("Tip Calc", join(dir, "new"), () => false, "python");
    expect(execFileSync("python3", ["main.py"], { cwd: made.path, encoding: "utf8" })).toBe("Hello from Tip Calc!\n");
    execFileSync("/bin/sh", ["-c", PROGRAMS.python.verify.join(" && ")], { cwd: made.path, stdio: "ignore" });
    expect(execFileSync("git", ["-C", made.path, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
  });

  it("in JavaScript already runs, and already passes its own test", async () => {
    const made = await createProject('Word "Count"', join(dir, "new"), () => false, "node");
    expect(execFileSync(process.execPath, ["main.js"], { cwd: made.path, encoding: "utf8" })).toBe('Hello from Word "Count"!\n');
    execFileSync("/bin/sh", ["-c", PROGRAMS.node.verify.join(" && ")], { cwd: made.path, stdio: "ignore" });
  });

  it("tells the model what kind of program it is and how it will be run", () => {
    const prompt = buildPrompt("add a discount", PROGRAMS.python.verify, undefined, "", "python");
    expect(prompt).toContain("python3 main.py");
    expect(prompt).toContain("`python3 -m unittest -q`");
    expect(prompt).toContain("never wait for a key press");
    expect(buildPrompt("add a discount", ["npm test"])).not.toContain("main.py");
  });
});

describe("programs in the web app", () => {
  it("are started by kind, listed as programs, and can be read", async () => {
    const ada = await signIn("ada@example.com");
    expect((await post("/api/new", { title: "Sums", kind: "ruby" }, ada)).status).toBe(400);
    expect((await post("/api/new", { title: "Sums", kind: "node", allowFree: true }, ada)).status).toBe(200);
    expect(await get("/api/projects", ada)).toMatchObject({ projects: [{ name: "sums", preview: false, managed: true, program: "JavaScript program", entry: "main.js" }] });
    const listed = (await get("/api/files?project=sums", ada)).files as { path: string }[];
    expect(listed.map((f) => f.path).sort()).toEqual([".gitignore", "greeting.js", "greeting.test.js", "main.js", "package.json"]);
    expect((await get("/api/file?project=sums&path=main.js", ada)).text).toContain('greeting("Sums")');
    expect((await fetch(`${base}/api/file?project=sums&path=..%2F..%2Fprojects.json`, { headers: { Cookie: ada } })).status).toBe(404);
    // Someone else has no such project to read.
    const eve = await signIn("eve@example.com");
    expect((await fetch(`${base}/api/files?project=sums`, { headers: { Cookie: eve } })).status).toBe(404);
  }, 30_000);

  it("run the saved version with what was typed in, and say how it ended", async () => {
    const ada = await signIn("ada@example.com");
    await post("/api/new", { title: "Sums", kind: "node" }, ada);
    expect(await (await post("/api/exec", { project: "sums" }, ada)).json()).toMatchObject({ output: "Hello from Sums!", ended: "", ok: true });

    // What is typed in reaches the program whole, even when it looks like an option of ladder's own.
    save(ada, "sums", "main.js", 'import { readFileSync } from "node:fs";\nconst typed = readFileSync(0, "utf8").split("\\n");\nconsole.log(typed.map(Number).reduce((a, b) => a + b, 0));\nconsole.log(typed.length);\n');
    expect(await (await post("/api/exec", { project: "sums", input: "2\n3\n--json" }, ada)).json()).toMatchObject({ output: "NaN\n3", ok: true });
    expect(await (await post("/api/exec", { project: "sums", input: "2\n3" }, ada)).json()).toMatchObject({ output: "5\n2", ok: true });
    expect((await post("/api/exec", { project: "sums", input: "x".repeat(10_001) }, ada)).status).toBe(400);

    // A program that fails says so, and what it printed first is kept.
    save(ada, "sums", "main.js", 'console.log("before");\nthrow new Error("it broke");\n');
    const broke = (await (await post("/api/exec", { project: "sums" }, ada)).json()) as { output: string; ended: string; ok: boolean };
    expect(broke).toMatchObject({ ok: false, ended: "It stopped with an error (exit code 1)." });
    expect(broke.output).toContain("before");
    expect(broke.output).toContain("it broke");
  }, 60_000);

  it("do not run a web page, or the general conversation", async () => {
    const ada = await signIn("ada@example.com");
    await post("/api/new", { title: "Shop" }, ada);
    expect((await post("/api/exec", { project: "shop" }, ada)).status).toBe(400);
    expect((await post("/api/exec", { project: "_chat" }, ada)).status).toBe(404);
    expect((await post("/api/exec", { project: "nothing" }, ada)).status).toBe(404);
  }, 30_000);
});
