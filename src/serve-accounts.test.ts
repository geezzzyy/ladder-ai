import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Accounts } from "./accounts.js";
import { loadProjects } from "./config.js";
import { readLedger } from "./ledger.js";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { paystack } from "./paystack.js";
import { AFRICA } from "./places.js";
import type { Paid, Rail } from "./rails.js";
import { createLadderServer, type Space } from "./serve.js";

/**
 * Stands in for the ladder command line. Like the real one it works in whichever folder LADDER_HOME names,
 * which is the whole of how one person's work is kept from another's.
 */
const FAKE_CLI = `
const fs = require("fs"), path = require("path");
const [cmd, ...rest] = process.argv.slice(2);
const home = process.env.LADDER_HOME, file = path.join(home, "projects.json");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const projects = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } };
if (cmd === "new") {
  const title = rest.filter((a) => !a.startsWith("--")).join(" "), name = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const dir = path.join(process.env.LADDER_PROJECTS_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>t</title><p>made in " + path.basename(home) + "</p>");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...projects(), [name]: { path: dir, verify: ["ladder:opens"], allowFree: true, managed: true } }));
  say({ type: "created", name });
} else if (cmd === "status") say({ type: "status", pending: [], keySet: true });
else if (cmd === "ask" || cmd === "chat") {
  if (cmd === "chat" && !projects()._chat) {
    const dir = path.join(process.env.LADDER_PROJECTS_DIR, "_chat");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...projects(), _chat: { path: dir, verify: ["true"], allowFree: true, managed: true, title: "Chat" } }));
  }
  const task = rest[rest.length - 1], cost = Number((/cost ([0-9.]+)/.exec(task) || [0, 0])[1]);
  const done = () => {
    fs.appendFileSync(path.join(home, "ledger.jsonl"), JSON.stringify({ ts: new Date().toISOString(), project: "p", costUsd: cost }) + "\\n");
    say({ type: "answer", text: "home=" + path.basename(home) + " cap=" + process.env.LADDER_TASK_CAP_USD, answered: true, spentUsd: cost });
  };
  if (task.includes("slow")) setTimeout(done, 700); else done();
} else if (cmd === "rename") {
  const all = projects(); all[rest[1]].title = rest[2];
  fs.writeFileSync(file, JSON.stringify(all));
  say({ type: "renamed", name: rest[1], title: rest[2] });
} else if (cmd === "remove") {
  const all = projects(), gone = all[rest[1]];
  if (rest.includes("--delete-files")) fs.rmSync(gone.path, { recursive: true, force: true });
  delete all[rest[1]];
  fs.writeFileSync(file, JSON.stringify(all));
  say({ type: "removed", name: rest[1], deletedFiles: rest.includes("--delete-files") });
} else if (cmd === "versions") say({ type: "versions", versions: [] });
else say({ type: "error", message: "unknown" });
`;

const KOBO_PER_USD = 200_000; // ₦1,600 to the dollar, plus a quarter.
let dir: string;
let server: Server;
let base: string;
let store: Accounts;
let sent: { email: string; code: string }[];
let publicUrl: string | undefined;
let eraseFails = false;
/** Set to run the service the way it is where people outside Nigeria pay in dollars. */
let dollars = false;
/** Stands in for Paystack: remembers what it was asked to start, and says a payment is paid when told to. */
let bank: Server;
let bankUrl = "";
let started: { email: string; amount: number; reference: string; callback_url: string; key: string }[];
let paidAs: Record<string, { status: string; amount: number; currency: string }>;
const SECRET = "sk_test_stand-in";
/** Set to add a second payment company for people outside Africa. This one stands in for it. */
let second = false;
let worldStarted: { email: string; amount: number; reference: string; returnTo: string; currency: string }[];
let worldPaid: Record<string, Paid>;
let worldPage: (reference: string) => string;
const world: Rail = {
  name: "world",
  start: async (email, amount, reference, returnTo, currency) => { worldStarted.push({ email, amount, reference, returnTo, currency }); return { url: worldPage(reference), providerRef: `w_${reference}` }; },
  // It knows payments only by its own name for them.
  verify: async (_reference, providerRef) => worldPaid[providerRef ?? ""] ?? { paid: false, kobo: 0, currency: "USD" },
  refund: async () => undefined,
  signed: (_raw, headers) => headers["x-world-key"] === "world-secret",
  paid: (raw) => { const b = JSON.parse(raw.toString("utf8")) as { done?: boolean; reference: string; amount: number; currency: string }; return b.done === true ? { reference: b.reference, kobo: b.amount, currency: b.currency } : undefined; },
};

function start(): Promise<void> {
  store = new Accounts(":memory:", { freeDailyKobo: 10_000, freeDailyTotalKobo: 1_000_000, ...(dollars ? { usd: { freeDailyUnits: 625, koboPerUnit: 16 } } : {}) });
  const space = (id: string): Space => {
    const home = join(dir, "people", id);
    return { projects: () => loadProjects(join(home, "projects.json")), results: () => [], feedsDir: join(home, "feeds"), spending: () => readLedger(join(home, "ledger.jsonl")), env: { LADDER_HOME: home, LADDER_PROJECTS_DIR: join(home, "projects") } };
  };
  server = createLadderServer({
    host: "127.0.0.1", cli: { cmd: process.execPath, pre: [join(dir, "cli.cjs")] }, webRoot: dir, jobs: 3,
    projects: () => ({ mine: { path: dir, verify: ["npm test"], allowFree: false } }), results: () => [],
    onCode: () => { throw new Error("no pairing code is made where people have accounts"); },
    accounts: { store, sendCode: async (email, code) => { sent.push({ email, code }); }, space, erase: (id) => { if (eraseFails) throw new Error("the disk said no"); rmSync(join(dir, "people", id), { recursive: true, force: true }); }, koboPerUsd: KOBO_PER_USD, ...(dollars ? { usd: { unitsPerUsd: 12_500, amountsUnits: [20_000, 100_000] }, showRate: (c: string) => ({ KES: 130 })[c] } : {}), ...(publicUrl !== undefined ? { publicUrl } : {}), ...(bankUrl ? { payments: { ...paystack(SECRET, bankUrl), amountsKobo: [50_000, 150_000] } } : {}), ...(second ? { otherPayments: { rail: world, amountsUnits: [50_000, 100_000], firstRailCountries: AFRICA } } : {}) },
  });
  return new Promise<void>((done) => server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ladder-people-"));
  writeFileSync(join(dir, "cli.cjs"), FAKE_CLI);
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
  sent = [];
  eraseFails = false;
  dollars = false;
  second = false;
  worldStarted = [];
  worldPaid = {};
  worldPage = (reference) => `https://pay.world.example/${reference}`;
  publicUrl = undefined;
  bankUrl = "";
  await start();
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: object, cookie = ""): Promise<Response> =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const get = (path: string, cookie = ""): Promise<Response> => fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });

async function signIn(email: string): Promise<string> {
  expect((await post("/api/signin/start", { email })).status).toBe(200);
  const code = sent.filter((m) => m.email === email.toLowerCase()).pop()?.code ?? "";
  const res = await post("/api/signin/finish", { email, code });
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}
async function make(cookie: string, title: string): Promise<string> {
  const res = await post("/api/new", { title, allowFree: true }, cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { name: string }).name;
}
interface Turn { status: string; text: string; task: string }
async function answer(cookie: string, project: string): Promise<Turn> {
  for (let i = 0; i < 100; i++) {
    const feed = (await (await get(`/api/feed?project=${project}`, cookie)).json()) as { turns: Turn[]; working: boolean };
    const last = feed.turns[feed.turns.length - 1];
    if (last && last.status !== "working" && !feed.working) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the task never finished");
}
const idOf = (cookie: string): string => store.bySession(cookie.slice("ladder_session=".length))?.id ?? "";
const me = async (cookie: string): Promise<{ paired: boolean; email?: string; freeKobo?: number; balanceKobo?: number }> => (await (await get("/api/me", cookie)).json()) as { paired: boolean; email?: string; freeKobo?: number; balanceKobo?: number };

describe("signing in to a ladder run for other people", () => {
  it("gives nothing to someone who has not signed in, and has no pairing code to guess", async () => {
    expect(await me("")).toEqual({ paired: false, accounts: true });
    expect((await get("/api/projects")).status).toBe(401);
    expect((await post("/api/run", { project: "mine", task: "x" })).status).toBe(401);
    expect((await post("/api/pair", { code: "ABCDEFGH" })).status).toBe(404);
  });

  it("signs a person in with the code sent to their address", async () => {
    const ada = await signIn("Ada@Example.com");
    expect(sent).toEqual([{ email: "ada@example.com", code: expect.stringMatching(/^\d{6}$/) as string }]);
    expect(await me(ada)).toEqual({ paired: true, accounts: true, email: "ada@example.com", freeKobo: 10_000, balanceKobo: 0, koboPerUsd: KOBO_PER_USD });
    // The server's own projects are not theirs.
    expect(await (await get("/api/projects", ada)).json()).toEqual({ projects: [], chat: true });
  });

  it("turns away a wrong code, a made-up address and a second request straight after the first", async () => {
    expect((await post("/api/signin/start", { email: "not an address" })).status).toBe(400);
    expect((await post("/api/signin/start", { email: "ada@example.com" })).status).toBe(200);
    expect((await post("/api/signin/start", { email: "ada@example.com" })).status).toBe(429);
    const right = sent[0]?.code ?? "";
    expect((await post("/api/signin/finish", { email: "ada@example.com", code: right === "111111" ? "222222" : "111111" })).status).toBe(401);
    expect((await post("/api/signin/finish", { email: "eve@example.com", code: right })).status).toBe(401);
    expect((await post("/api/signin/finish", { email: "ada@example.com", code: right })).status).toBe(200);
  });

  it("will not send codes without end for one computer", async () => {
    for (let i = 0; i < 12; i++) expect((await post("/api/signin/start", { email: `p${i}@example.com` })).status).toBe(200);
    expect((await post("/api/signin/start", { email: "p99@example.com" })).status).toBe(429);
    expect(sent).toHaveLength(12);
  });

  it("ends the session on signing out", async () => {
    const ada = await signIn("ada@example.com");
    expect((await post("/api/unpair", {}, ada)).status).toBe(200);
    expect((await get("/api/projects", ada)).status).toBe(401);
  });

  it("marks its cookie for encrypted connections only, and answers to its public name, behind a proxy", async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    store.close();
    publicUrl = "https://app.example.com";
    await start();
    const status = await new Promise<number>((done, fail) => { request(base + "/api/me", { headers: { Host: "app.example.com" } }, (res) => { res.resume(); done(res.statusCode ?? 0); }).on("error", fail).end(); });
    expect(status).toBe(200);
    await post("/api/signin/start", { email: "ada@example.com" });
    const res = await post("/api/signin/finish", { email: "ada@example.com", code: sent[0]?.code ?? "" });
    expect(res.headers.get("set-cookie")).toMatch(/; Secure$/);
  });
});

describe("one person's work and another's", () => {
  it("are kept apart: the same project name is two projects, and neither can reach the other's", async () => {
    const ada = await signIn("ada@example.com");
    const eve = await signIn("eve@example.com");
    expect(await make(ada, "Shop")).toBe("shop");
    expect(await (await get("/api/projects", eve)).json()).toEqual({ projects: [], chat: true });

    // Everything that takes a project, asked for by the wrong person.
    for (const path of ["/api/feed?project=shop", "/api/status?project=shop", "/api/preview?project=shop", "/api/versions?project=shop", "/api/diff?project=shop&run=r1", "/api/picture?project=shop&run=r1", "/api/option?project=shop&id=a&n=1"]) expect([path, (await get(path, eve)).status]).toEqual([path, 404]);
    for (const [path, body] of [["/api/run", { project: "shop", task: "x", mode: "ask" }], ["/api/apply", { project: "shop", run: "r1" }], ["/api/discard", { project: "shop", run: "r1" }], ["/api/undo", { project: "shop", run: "r1" }], ["/api/back", { project: "shop", version: "abcdef1" }], ["/api/use-picture", { project: "shop", id: "a", n: 1 }], ["/api/rename", { project: "shop", title: "Mine now" }], ["/api/remove", { project: "shop", confirm: "shop" }]] as const) expect([path, (await post(path, body, eve)).status]).toEqual([path, 404]);

    expect(await make(eve, "Shop")).toBe("shop");
    await post("/api/run", { project: "shop", task: "ada asks", mode: "ask" }, ada);
    await post("/api/run", { project: "shop", task: "eve asks", mode: "ask" }, eve);
    const [a, e] = [await answer(ada, "shop"), await answer(eve, "shop")];
    expect([a.task, e.task]).toEqual(["ada asks", "eve asks"]);
    // Each ran in its own folder.
    expect(a.text.split(" ")[0]).not.toBe(e.text.split(" ")[0]);
    const feed = (await (await get("/api/feed?project=shop", ada)).json()) as { turns: Turn[] };
    expect(feed.turns.map((t) => t.task)).toEqual(["ada asks"]);
  });

  it("shows each their own page in the preview, and a stopped task is only their own", async () => {
    const ada = await signIn("ada@example.com");
    const eve = await signIn("eve@example.com");
    await make(ada, "Shop");
    await make(eve, "Shop");
    const shown = async (cookie: string): Promise<string> => {
      const { path } = (await (await get("/api/preview?project=shop", cookie)).json()) as { path: string };
      return (await get(path)).text();
    };
    const [a, e] = [await shown(ada), await shown(eve)];
    expect(a).toContain("made in ");
    expect(a).not.toBe(e);

    await post("/api/run", { project: "shop", task: "slow", mode: "ask" }, ada);
    // Eve stopping "shop" stops nothing of Ada's.
    await post("/api/stop", { project: "shop" }, eve);
    expect((await answer(ada, "shop")).status).toBe("done");
  });

  it("lets a person run one task at a time, without holding up anyone else", async () => {
    const ada = await signIn("ada@example.com");
    const eve = await signIn("eve@example.com");
    await make(ada, "One");
    await make(ada, "Two");
    await make(eve, "One");
    expect((await post("/api/run", { project: "one", task: "slow", mode: "ask" }, ada)).status).toBe(200);
    expect((await post("/api/run", { project: "two", task: "x", mode: "ask" }, ada)).status).toBe(409);
    expect((await post("/api/run", { project: "one", task: "x", mode: "ask" }, eve)).status).toBe(200);
    await answer(ada, "one");
    expect((await post("/api/run", { project: "two", task: "x", mode: "ask" }, ada)).status).toBe(200);
    await answer(ada, "two");
  });

  it("stops a person at a dozen projects", async () => {
    const ada = await signIn("ada@example.com");
    for (let i = 0; i < 12; i++) await make(ada, `Site ${i}`);
    const res = await post("/api/new", { title: "One more" }, ada);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "You can have up to 12 projects here."]);
  }, 30_000);
});

describe("what a task costs", () => {
  it("is taken from the person who ran it, and their next task has that much less to spend", async () => {
    const ada = await signIn("ada@example.com");
    const eve = await signIn("eve@example.com");
    await make(ada, "Shop");
    await post("/api/run", { project: "shop", task: "cost 0.02", mode: "ask" }, ada);
    // The whole of today's free allowance, as dollars of model use.
    expect((await answer(ada, "shop")).text).toContain("cap=0.050000");
    expect(await me(ada)).toMatchObject({ freeKobo: 10_000 - 4000, balanceKobo: 0 });
    expect(await me(eve)).toMatchObject({ freeKobo: 10_000 });

    await post("/api/run", { project: "shop", task: "cost 0.04", mode: "ask" }, ada);
    expect((await answer(ada, "shop")).text).toContain("cap=0.030000");
    // Over what was left: the free allowance is used up, and nothing is owed.
    expect(await me(ada)).toMatchObject({ freeKobo: 0, balanceKobo: 0 });

    // With nothing left the task still starts, with nothing to spend: only models that cost nothing are tried.
    await post("/api/run", { project: "shop", task: "free one", mode: "ask" }, ada);
    expect((await answer(ada, "shop")).text).toContain("cap=0.000000");
  });

  it("comes out of what was paid for once the free allowance is gone", async () => {
    const ada = await signIn("ada@example.com");
    const id = store.bySession(ada.slice("ladder_session=".length))?.id ?? "";
    store.topUp(id, 150_000, "pay-1", "Top-up");
    await make(ada, "Shop");
    await post("/api/run", { project: "shop", task: "cost 0.10", mode: "ask" }, ada);
    await answer(ada, "shop");
    expect(await me(ada)).toMatchObject({ freeKobo: 0, balanceKobo: 150_000 - 10_000 });
    expect(store.entries(id).map((e) => [e.kind, e.kobo])).toEqual([["job", -10_000], ["topup", 150_000]]);
  });
});

describe("adding money", () => {
  const restart = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    store.close();
    started = [];
    paidAs = {};
    bank = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        const answer = (o: object): void => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
        if (req.url === "/transaction/initialize") {
          const asked = JSON.parse(body) as { email: string; amount: number; reference: string; callback_url: string };
          started.push({ ...asked, key: req.headers.authorization ?? "" });
          return answer({ status: true, data: { authorization_url: `https://checkout.paystack.example/${asked.reference}` } });
        }
        const ref = (req.url ?? "").split("/").pop() ?? "";
        return answer({ status: true, data: { reference: ref, ...(paidAs[ref] ?? { status: "abandoned", amount: 0, currency: "NGN" }) } });
      });
    });
    await new Promise<void>((done) => bank.listen(0, "127.0.0.1", done));
    bankUrl = `http://127.0.0.1:${(bank.address() as AddressInfo).port}`;
    await start();
  };
  beforeEach(restart);
  afterEach(() => { bank.closeAllConnections(); bank.close(); });

  const notice = (body: object, key = SECRET): Promise<Response> => {
    const raw = JSON.stringify(body);
    return fetch(`${base}/api/paystack/notice`, { method: "POST", headers: { "Content-Type": "application/json", "x-paystack-signature": createHmac("sha512", key).update(raw).digest("hex") }, body: raw });
  };
  const begin = async (cookie: string, kobo: number): Promise<string> => {
    const res = await post("/api/topup", { kobo }, cookie);
    expect(res.status).toBe(200);
    const ref = started[started.length - 1]?.reference ?? "";
    expect(await res.json()).toEqual({ url: `https://checkout.paystack.example/${ref}` });
    return ref;
  };

  it("offers the amounts, and sends the person to Paystack to pay one of them", async () => {
    const ada = await signIn("ada@example.com");
    expect(await me(ada)).toMatchObject({ topUps: [50_000, 150_000] });
    const ref = await begin(ada, 150_000);
    expect(started).toEqual([{ email: "ada@example.com", amount: 150_000, currency: "NGN", reference: ref, callback_url: `${base}/`, key: `Bearer ${SECRET}` }]);
    // Starting to pay is not paying.
    expect(await me(ada)).toMatchObject({ balanceKobo: 0 });
    expect((await post("/api/topup", { kobo: 1 }, ada)).status).toBe(400);
    expect((await post("/api/topup", { kobo: 150_000 })).status).toBe(401);
  });

  it("adds the money when Paystack says it was paid, once, however often it says so", async () => {
    const ada = await signIn("ada@example.com");
    const ref = await begin(ada, 150_000);
    const paid = { event: "charge.success", data: { reference: ref, amount: 150_000, currency: "NGN", status: "success" } };
    expect((await notice(paid)).status).toBe(200);
    expect((await notice(paid)).status).toBe(200);
    expect(await me(ada)).toMatchObject({ balanceKobo: 150_000 });
  });

  it("adds nothing for a notice that Paystack did not sign", async () => {
    const ada = await signIn("ada@example.com");
    const ref = await begin(ada, 150_000);
    const paid = { event: "charge.success", data: { reference: ref, amount: 150_000, currency: "NGN", status: "success" } };
    expect((await notice(paid, "sk_test_someone-elses")).status).toBe(401);
    expect((await fetch(`${base}/api/paystack/notice`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(paid) })).status).toBe(401);
    expect(await me(ada)).toMatchObject({ balanceKobo: 0 });
  });

  it("adds nothing for less than was asked, another currency, a failed payment, or a payment it never started", async () => {
    const ada = await signIn("ada@example.com");
    const ref = await begin(ada, 150_000);
    for (const data of [
      { reference: ref, amount: 100, currency: "NGN", status: "success" },
      { reference: ref, amount: 150_000, currency: "USD", status: "success" },
      { reference: ref, amount: 150_000, currency: "NGN", status: "failed" },
      { reference: "ladder-000000000000000000000000", amount: 150_000, currency: "NGN", status: "success" },
    ]) expect((await notice({ event: "charge.success", data })).status).toBe(200);
    expect((await notice({ event: "transfer.success", data: { reference: ref, amount: 150_000, currency: "NGN", status: "success" } })).status).toBe(200);
    expect(await me(ada)).toMatchObject({ balanceKobo: 0 });
  });

  it("checks with Paystack when the person comes back, and does not take their word for it", async () => {
    const ada = await signIn("ada@example.com");
    const ref = await begin(ada, 50_000);
    // Back from the payment page without having paid.
    expect(await (await post("/api/topup/check", { reference: ref }, ada)).json()).toMatchObject({ added: false, balanceKobo: 0 });
    paidAs[ref] = { status: "success", amount: 50_000, currency: "NGN" };
    expect(await (await post("/api/topup/check", { reference: ref }, ada)).json()).toMatchObject({ added: true, kobo: 50_000, balanceKobo: 50_000 });
    // Reloading the page they came back to adds nothing more.
    expect(await (await post("/api/topup/check", { reference: ref }, ada)).json()).toMatchObject({ added: true, balanceKobo: 50_000 });
  });

  it("gives a payment to the person who started it, whoever asks about it", async () => {
    const ada = await signIn("ada@example.com");
    const eve = await signIn("eve@example.com");
    const ref = await begin(ada, 50_000);
    paidAs[ref] = { status: "success", amount: 50_000, currency: "NGN" };
    expect((await post("/api/topup/check", { reference: ref }, eve)).status).toBe(404);
    expect(await me(eve)).toMatchObject({ balanceKobo: 0 });
    expect(await me(ada)).toMatchObject({ balanceKobo: 0 });
    await post("/api/topup/check", { reference: ref }, ada);
    expect(await me(ada)).toMatchObject({ balanceKobo: 50_000 });
  });

  it("stops someone starting payments over and over", async () => {
    const ada = await signIn("ada@example.com");
    for (let i = 0; i < 10; i++) await begin(ada, 50_000);
    expect((await post("/api/topup", { kobo: 50_000 }, ada)).status).toBe(429);
  });
  it("lets a person ask for their unused balance back, which sets it aside until it is dealt with", async () => {
    const ada = await signIn("ada@example.com");
    expect((await post("/api/refund/ask", { confirm: true }, ada)).status).toBe(400);
    const ref = await begin(ada, 150_000);
    paidAs[ref] = { status: "success", amount: 150_000, currency: "NGN" };
    await post("/api/topup/check", { reference: ref }, ada);
    expect((await post("/api/refund/ask", {}, ada)).status).toBe(400);
    expect((await post("/api/refund/ask", { confirm: true })).status).toBe(401);
    const asked = await post("/api/refund/ask", { confirm: true }, ada);
    expect(await asked.json()).toMatchObject({ balanceKobo: 0, refund: { waitingKobo: 150_000 } });
    expect(await me(ada)).toMatchObject({ balanceKobo: 0, refund: { waitingKobo: 150_000 } });
    expect((await post("/api/refund/ask", { confirm: true }, ada)).status).toBe(400);
    // Declined by the operator: it is theirs to spend again, and they are told.
    store.closeRefund(store.refunds()[0]?.id ?? 0, 0, "Please write to us first");
    expect(await me(ada)).toMatchObject({ balanceKobo: 150_000, refund: { outcome: "declined", note: "Please write to us first" } });
  });

  it("will not set a balance aside while a task that may spend it is running", async () => {
    const ada = await signIn("ada@example.com");
    const ref = await begin(ada, 50_000);
    paidAs[ref] = { status: "success", amount: 50_000, currency: "NGN" };
    await post("/api/topup/check", { reference: ref }, ada);
    const p = await make(ada, "Busy");
    await post("/api/run", { project: p, mode: "ask", task: "slow cost 0.01" }, ada);
    expect((await post("/api/refund/ask", { confirm: true }, ada)).status).toBe(409);
    await answer(ada, p);
    expect((await post("/api/refund/ask", { confirm: true }, ada)).status).toBe(200);
  });
  it("asks someone new where they are, then charges them in dollars and shows their own money beside it", async () => {
    dollars = true;
    await restart();
    const ken = await signIn("ken@example.com");
    expect(await me(ken)).toMatchObject({ currency: "NGN", country: null, topUps: [50_000, 150_000] });
    expect(((await (await get("/api/places", ken)).json()) as { places: { code: string }[] }).places.some((p) => p.code === "KE")).toBe(true);
    expect((await post("/api/place", { country: "Atlantis" }, ken)).status).toBe(400);
    expect((await post("/api/place", { country: "KE" })).status).toBe(401);
    expect((await post("/api/place", { country: "KE" }, ken)).status).toBe(200);
    expect(await me(ken)).toMatchObject({ currency: "USD", country: "KE", unitsPerMajor: 10_000, koboPerUsd: 12_500, freeKobo: 625, show: { code: "KES", perMajor: 130 }, topUps: [20_000, 100_000] });

    // A naira amount is not on offer to them; $2 is, and Paystack is asked for 200 cents in dollars.
    expect((await post("/api/topup", { kobo: 50_000 }, ken)).status).toBe(400);
    const ref = await begin(ken, 20_000);
    expect(started[started.length - 1]).toMatchObject({ amount: 200, currency: "USD", reference: ref });
    const paid = (amount: number, currency: string): object => ({ event: "charge.success", data: { reference: ref, amount, currency, status: "success" } });
    await notice(paid(200, "NGN"));
    await notice(paid(20_000, "USD"));
    expect(await me(ken)).toMatchObject({ balanceKobo: 0 });
    await notice(paid(200, "USD"));
    expect(await me(ken)).toMatchObject({ balanceKobo: 20_000 });

    // A task costing 10 cents of model use is charged at cost plus a quarter: 625 units free, 625 from what was paid.
    const p = await make(ken, "Safari");
    await post("/api/run", { project: p, mode: "ask", task: "cost 0.10" }, ken);
    expect((await answer(ken, p)).text).toContain(`cap=${((625 + 20_000) / 12_500).toFixed(6)}`);
    expect(await me(ken)).toMatchObject({ freeKobo: 0, balanceKobo: 19_375 });
    // Money held in dollars stays in dollars.
    expect((await post("/api/place", { country: "NG" }, ken)).status).toBe(409);
    expect((await post("/api/place", { country: "GH" }, ken)).status).toBe(200);
  });

  it("leaves people in Nigeria paying in naira on the same service", async () => {
    dollars = true;
    await restart();
    const ada = await signIn("ada@example.com");
    expect((await post("/api/place", { country: "NG" }, ada)).status).toBe(200);
    expect(await me(ada)).toMatchObject({ currency: "NGN", country: "NG", unitsPerMajor: 100, koboPerUsd: KOBO_PER_USD, freeKobo: 10_000, topUps: [50_000, 150_000] });
    expect((await me(ada)) as { show?: unknown }).not.toHaveProperty("show");
    const ref = await begin(ada, 50_000);
    expect(started[started.length - 1]).toMatchObject({ amount: 50_000, currency: "NGN", reference: ref });
  });

  it("sends people outside Africa to a second company, with its own amounts, and Africa still to Paystack", async () => {
    dollars = true;
    second = true;
    await restart();
    const bia = await signIn("bia@example.com");
    await post("/api/place", { country: "BR" }, bia);
    expect(await me(bia)).toMatchObject({ currency: "USD", country: "BR", topUps: [50_000, 100_000] });
    // Paystack's $2 is not on offer to her, and Paystack is never asked.
    expect((await post("/api/topup", { kobo: 20_000 }, bia)).status).toBe(400);
    const res = await post("/api/topup", { kobo: 50_000 }, bia);
    const ref = worldStarted[0]?.reference ?? "";
    expect(await res.json()).toEqual({ url: `https://pay.world.example/${ref}` });
    expect(worldStarted[0]).toMatchObject({ email: "bia@example.com", amount: 500, currency: "USD" });
    expect(started).toEqual([]);
    expect(store.payment(ref)).toMatchObject({ rail: "world", providerRef: `w_${ref}` });

    const ken = await signIn("ken@example.com");
    await post("/api/place", { country: "KE" }, ken);
    expect(await me(ken)).toMatchObject({ currency: "USD", topUps: [20_000, 100_000] });
    await begin(ken, 20_000);
    expect(started[started.length - 1]).toMatchObject({ amount: 200, currency: "USD" });
    const ada = await signIn("ada@example.com");
    await post("/api/place", { country: "NG" }, ada);
    expect(await me(ada)).toMatchObject({ currency: "NGN", topUps: [50_000, 150_000] });
  });

  it("takes each company's word only for the payments that company started", async () => {
    dollars = true;
    second = true;
    await restart();
    const bia = await signIn("bia@example.com");
    await post("/api/place", { country: "BR" }, bia);
    await post("/api/topup", { kobo: 50_000 }, bia);
    const ref = worldStarted[0]?.reference ?? "";
    const tell = (body: object, key: string): Promise<Response> => fetch(`${base}/api/pay/world/notice`, { method: "POST", headers: { "Content-Type": "application/json", "x-world-key": key }, body: JSON.stringify(body) });

    // Paystack, properly signed, saying her payment was paid: it was not Paystack's payment to vouch for.
    expect((await notice({ event: "charge.success", data: { reference: ref, amount: 500, currency: "USD", status: "success" } })).status).toBe(200);
    expect(await me(bia)).toMatchObject({ balanceKobo: 0 });
    // The second company, but not signed by it; and a company nobody set up.
    expect((await tell({ done: true, reference: ref, amount: 500, currency: "USD" }, "guess")).status).toBe(401);
    expect((await fetch(`${base}/api/pay/nobody/notice`, { method: "POST", body: "{}" })).ok).toBe(false);
    expect(await me(bia)).toMatchObject({ balanceKobo: 0 });
    // The wrong amount, then the right one, then the same notice again.
    await tell({ done: true, reference: ref, amount: 5, currency: "USD" }, "world-secret");
    expect(await me(bia)).toMatchObject({ balanceKobo: 0 });
    expect((await tell({ done: true, reference: ref, amount: 500, currency: "USD" }, "world-secret")).status).toBe(200);
    await tell({ done: true, reference: ref, amount: 500, currency: "USD" }, "world-secret");
    expect(await me(bia)).toMatchObject({ balanceKobo: 50_000 });

    // And the other way round: the second company cannot vouch for a payment Paystack started.
    const ken = await signIn("ken@example.com");
    await post("/api/place", { country: "KE" }, ken);
    const kenRef = await begin(ken, 20_000);
    await tell({ done: true, reference: kenRef, amount: 200, currency: "USD" }, "world-secret");
    expect(await me(ken)).toMatchObject({ balanceKobo: 0 });
  });

  it("asks the company that took a payment, by its own name for it, when the person comes back", async () => {
    dollars = true;
    second = true;
    await restart();
    const bia = await signIn("bia@example.com");
    await post("/api/place", { country: "BR" }, bia);
    await post("/api/topup", { kobo: 100_000 }, bia);
    const ref = worldStarted[0]?.reference ?? "";
    expect(await (await post("/api/topup/check", { reference: ref }, bia)).json()).toMatchObject({ added: false });
    paidAs[ref] = { status: "success", amount: 1000, currency: "USD" }; // Paystack "knows" it too; it must not be asked.
    expect(await (await post("/api/topup/check", { reference: ref }, bia)).json()).toMatchObject({ added: false });
    worldPaid[`w_${ref}`] = { paid: true, kobo: 1000, currency: "USD" };
    expect(await (await post("/api/topup/check", { reference: ref }, bia)).json()).toMatchObject({ added: true, kobo: 100_000 });
    expect(await me(bia)).toMatchObject({ balanceKobo: 100_000 });
  });

  it("never sends a person to a payment page that is not encrypted", async () => {
    dollars = true;
    second = true;
    await restart();
    worldPage = (reference) => `http://pay.world.example/${reference}`;
    const bia = await signIn("bia@example.com");
    await post("/api/place", { country: "BR" }, bia);
    expect((await post("/api/topup", { kobo: 50_000 }, bia)).status).toBe(502);
  });

  it("has no countries to choose where only naira is taken", async () => {
    const ada = await signIn("ada@example.com");
    expect((await get("/api/places", ada)).status).toBe(404);
    expect((await post("/api/place", { country: "KE" }, ada)).status).toBe(404);
    expect(await me(ada)).not.toHaveProperty("currency");
  });
});

describe("where nobody can pay", () => {
  it("has no payment routes at all", async () => {
    const ada = await signIn("ada@example.com");
    expect((await me(ada) as { topUps?: unknown }).topUps).toBeUndefined();
    expect((await post("/api/topup", { kobo: 150_000 }, ada)).status).toBe(404);
    expect((await post("/api/paystack/notice", { event: "charge.success" })).status).toBe(401);
  });
});

describe("deleting an account", () => {

  it("needs the address typed out, and removes the person's work, sign-in and address", async () => {
    const ada = await signIn("ada@example.com");
    const eve = await signIn("eve@example.com");
    const [adaId, eveId] = [idOf(ada), idOf(eve)];
    await make(ada, "Shop");
    await make(eve, "Shop");
    const { path } = (await (await get("/api/preview?project=shop", ada)).json()) as { path: string };
    expect((await post("/api/account/delete", {}, ada)).status).toBe(400);
    expect((await post("/api/account/delete", { email: "eve@example.com" }, ada)).status).toBe(400);
    expect(existsSync(join(dir, "people", adaId, "projects", "shop"))).toBe(true);

    const res = await post("/api/account/delete", { email: " Ada@Example.com " }, ada);
    expect([res.status, res.headers.get("set-cookie")]).toEqual([200, expect.stringContaining("Max-Age=0") as string]);
    expect(existsSync(join(dir, "people", adaId))).toBe(false);
    expect((await get("/api/projects", ada)).status).toBe(401);
    // A preview address handed out before stops working with the account.
    expect((await get(path)).status).toBe(404);
    // Nobody else is touched.
    expect(existsSync(join(dir, "people", eveId, "projects", "shop"))).toBe(true);
    expect(((await (await get("/api/projects", eve)).json()) as { projects: unknown[] }).projects).toHaveLength(1);
  });

  it("lets the same address start again from nothing, but not with a second free allowance that day", async () => {
    const ada = await signIn("ada@example.com");
    const first = idOf(ada);
    await make(ada, "Shop");
    await post("/api/run", { project: "shop", task: "cost 0.02", mode: "ask" }, ada);
    await answer(ada, "shop");
    await post("/api/account/delete", { email: "ada@example.com" }, ada);

    // Codes are limited to one a minute for an address; the clock is the store's, so sign in through it.
    const again = store.signIn("ada@example.com", (() => { try { return store.newCode("ada@example.com"); } catch { return ""; } })());
    expect(again).toBeDefined();
    const cookie = `ladder_session=${again?.token ?? ""}`;
    expect(idOf(cookie)).not.toBe(first);
    expect(await (await get("/api/projects", cookie)).json()).toEqual({ projects: [], chat: true });
    expect(await me(cookie)).toMatchObject({ email: "ada@example.com", freeKobo: 10_000 - 4000, balanceKobo: 0 });
  });

  it("keeps the record of money, without the address, and gives up what was left", async () => {
    const ada = await signIn("ada@example.com");
    const id = idOf(ada);
    store.topUp(id, 150_000, "pay-1", "Top-up");
    await post("/api/account/delete", { email: "ada@example.com" }, ada);
    expect(store.entries(id).map((e) => [e.kind, e.kobo])).toEqual([["closed", -150_000], ["topup", 150_000]]);
    expect(store.allowance(id).balanceKobo).toBe(0);
  });

  it("waits for a running task to be stopped", async () => {
    const ada = await signIn("ada@example.com");
    await make(ada, "Shop");
    await post("/api/run", { project: "shop", task: "slow", mode: "ask" }, ada);
    expect((await post("/api/account/delete", { email: "ada@example.com" }, ada)).status).toBe(409);
    await answer(ada, "shop");
    expect((await post("/api/account/delete", { email: "ada@example.com" }, ada)).status).toBe(200);
  });

  it("leaves the account as it was if the files could not be removed", async () => {
    const ada = await signIn("ada@example.com");
    await make(ada, "Shop");
    eraseFails = true;
    expect((await post("/api/account/delete", { email: "ada@example.com" }, ada)).status).toBe(500);
    expect(((await (await get("/api/projects", ada)).json()) as { projects: unknown[] }).projects).toHaveLength(1);
    eraseFails = false;
    expect((await post("/api/account/delete", { email: "ada@example.com" }, ada)).status).toBe(200);
  });
});

describe("renaming and deleting a project", () => {
  it("shows the name as it was last written", async () => {
    const ada = await signIn("ada@example.com");
    await make(ada, "Shop");
    expect((await post("/api/rename", { project: "shop", title: "  " }, ada)).status).toBe(400);
    expect(await (await post("/api/rename", { project: "shop", title: "Mama Put Kitchen" }, ada)).json()).toEqual({ title: "Mama Put Kitchen" });
    expect(await (await get("/api/projects", ada)).json()).toMatchObject({ projects: [{ name: "shop", title: "Mama Put Kitchen" }] });
  });

  it("deletes only when the name is typed, not while it is being worked on, and takes its conversation with it", async () => {
    const ada = await signIn("ada@example.com");
    await make(ada, "Shop");
    await post("/api/run", { project: "shop", task: "slow", mode: "ask" }, ada);
    expect((await post("/api/remove", { project: "shop", confirm: "shop" }, ada)).status).toBe(409);
    await answer(ada, "shop");
    expect((await post("/api/remove", { project: "shop" }, ada)).status).toBe(400);
    expect((await post("/api/remove", { project: "shop", confirm: "shap" }, ada)).status).toBe(400);
    expect(await (await post("/api/remove", { project: "shop", confirm: "shop" }, ada)).json()).toEqual({ removed: true, deletedFiles: true });
    expect(await (await get("/api/projects", ada)).json()).toEqual({ projects: [], chat: true });

    // A new project given the same name starts with a clean page, and room has been made under the limit.
    await make(ada, "Shop");
    expect(((await (await get("/api/feed?project=shop", ada)).json()) as { turns: unknown[] }).turns).toEqual([]);
  });
});

describe("the general conversation", () => {
  it("answers before any project exists, is charged like other work, and is not listed as a project", async () => {
    const ada = await signIn("ada@example.com");
    expect(((await (await get("/api/feed?project=_chat", ada)).json()) as { turns: unknown[] }).turns).toEqual([]);
    expect((await get("/api/status?project=_chat", ada)).status).toBe(200);
    expect((await post("/api/chat", { task: "  " }, ada)).status).toBe(400);
    const before = (await me(ada)).freeKobo ?? 0;
    expect((await post("/api/chat", { task: "what is a loop? cost 0.01" }, ada)).status).toBe(200);
    const said = await answer(ada, "_chat");
    expect(said).toMatchObject({ status: "done", task: "what is a loop? cost 0.01" });
    expect((await me(ada)).freeKobo).toBe(before - 0.01 * KOBO_PER_USD);
    expect(await (await get("/api/projects", ada)).json()).toEqual({ projects: [], chat: true });
    expect(existsSync(join(dir, "people", idOf(ada), "projects", "_chat"))).toBe(true);
  });

  it("cannot be built in, published, renamed or removed like a project", async () => {
    const ada = await signIn("ada@example.com");
    await post("/api/chat", { task: "hello" }, ada);
    await answer(ada, "_chat");
    for (const [path, body] of [["/api/run", { project: "_chat", task: "make a page", mode: "run" }], ["/api/rename", { project: "_chat", title: "Mine" }], ["/api/remove", { project: "_chat", confirm: "_chat" }], ["/api/publish", { project: "_chat" }]] as const)
      expect((await post(path, body, ada)).status, path).toBe(404);
  });

  it("does not count toward the limit on projects, and one person's is not another's", async () => {
    const ada = await signIn("ada@example.com");
    const ben = await signIn("ben@example.com");
    await post("/api/chat", { task: "ada's secret" }, ada);
    await answer(ada, "_chat");
    expect(((await (await get("/api/feed?project=_chat", ben)).json()) as { turns: unknown[] }).turns).toEqual([]);
    for (let i = 0; i < 12; i++) await make(ada, `Site ${i}`);
    expect((await post("/api/new", { title: "One more", allowFree: true }, ada)).status).toBe(400);
  });

  it("waits its turn behind the person's other work, and forgets everything when asked to start afresh", async () => {
    const ada = await signIn("ada@example.com");
    await make(ada, "Shop");
    await post("/api/run", { project: "shop", task: "slow", mode: "ask" }, ada);
    expect((await post("/api/chat", { task: "hello" }, ada)).status).toBe(409);
    await answer(ada, "shop");
    await post("/api/chat", { task: "slow hello" }, ada);
    expect((await post("/api/chat", { task: "again" }, ada)).status).toBe(409);
    expect((await post("/api/chat/clear", {}, ada)).status).toBe(409);
    await answer(ada, "_chat");
    expect(await (await post("/api/chat/clear", {}, ada)).json()).toEqual({ cleared: true });
    expect(((await (await get("/api/feed?project=_chat", ada)).json()) as { turns: unknown[] }).turns).toEqual([]);
    expect(existsSync(join(dir, "people", idOf(ada), "projects", "_chat"))).toBe(false);
  });
});
