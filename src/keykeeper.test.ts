import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { costOf, KeyKeeper, usageIn, type Pass, type PassTerms } from "./keykeeper.js";

const REAL = "sk-real-key-never-to-leave";
let provider: Server;
let keeper: KeyKeeper;
let seen: { path: string; auth: string; title: string; cookie: string; body: string }[];
let reply: { status: number; type: string; body: string | string[] };
let terms: PassTerms;

beforeEach(async () => {
  seen = [];
  reply = { status: 200, type: "application/json", body: JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 1000, completion_tokens: 500, cost: 0.02 } }) };
  provider = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += String(c); });
    req.on("end", () => {
      seen.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", title: String(req.headers["x-title"] ?? ""), cookie: String(req.headers.cookie ?? ""), body });
      res.writeHead(reply.status, { "Content-Type": reply.type });
      if (typeof reply.body === "string") { res.end(reply.body); return; }
      const parts = [...reply.body];
      const next = (): void => { const p = parts.shift(); if (p === undefined) res.end(); else { res.write(p); setTimeout(next, 20); } };
      next();
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  keeper = new KeyKeeper();
  await keeper.start();
  terms = { upstream: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/api/v1/`, key: REAL, model: "qwen/q", capUsd: 0.05, maxRequests: 10, ttlMs: 60_000, inputUsdPerM: 1, outputUsdPerM: 2 };
});
afterEach(() => { keeper.stop(); provider.closeAllConnections(); provider.close(); });

const ask = (pass: Pass, over: { path?: string; token?: string; model?: string; method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> =>
  fetch(pass.baseUrl + (over.path ?? "/chat/completions"), { method: over.method ?? "POST", headers: { Authorization: `Bearer ${over.token ?? pass.token}`, "Content-Type": "application/json", ...over.headers }, ...(over.method === "GET" ? {} : { body: over.body ?? JSON.stringify({ model: over.model ?? "qwen/q", messages: [] }) }) });

describe("the key keeper", () => {
  it("sends a request on with the real key, which the caller never sees", async () => {
    const pass = keeper.issue(terms);
    const res = await ask(pass, { headers: { Cookie: "session=1" } });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain('"content":"hi"');
    expect(seen).toEqual([{ path: "/api/v1/chat/completions", auth: `Bearer ${REAL}`, title: "Ladder AI", cookie: "", body: '{"model":"qwen/q","messages":[]}' }]);
    expect(pass.token).not.toBe(REAL);
    expect(text + JSON.stringify([...res.headers]) + pass.baseUrl).not.toContain(REAL);
    expect([pass.spentUsd(), pass.requests()]).toEqual([0.02, 1]);
  });

  it("turns away anything without the right pass, all in the same words", async () => {
    const pass = keeper.issue(terms);
    const other = keeper.issue(terms);
    const wrongId = { ...pass, baseUrl: pass.baseUrl.replace(/[0-9a-f]{18}$/, "0".repeat(18)) };
    for (const res of [await ask(pass, { token: "guess" }), await ask(pass, { token: other.token }), await ask(pass, { token: "" }), await ask(wrongId)]) {
      expect(res.status).toBe(401);
      expect(await res.text()).toContain("This pass is not valid.");
    }
    pass.revoke();
    expect((await ask(pass)).status).toBe(401);
    expect((await ask(keeper.issue({ ...terms, ttlMs: -1 }))).status).toBe(401);
    expect(seen).toEqual([]);
  });

  it("is good for one model and for asking it things, nothing else", async () => {
    const pass = keeper.issue(terms);
    expect((await ask(pass, { model: "dear/model" })).status).toBe(403);
    expect((await ask(pass, { body: "{oops" })).status).toBe(400);
    for (const path of ["/key", "/credits", "/keys", "/chat/completions/../key", "/models"]) expect((await ask(pass, { path })).status, path).toBe(404);
    expect((await ask(pass, { method: "GET" })).status).toBe(404);
    expect((await ask(pass, { body: JSON.stringify({ model: "qwen/q", pad: "x".repeat(21 * 1024 * 1024) }) })).status).toBe(413);
    expect(seen).toEqual([]);
  });

  it("stops at the spending cap and at the request limit", async () => {
    const pass = keeper.issue(terms);
    for (let i = 0; i < 3; i++) await (await ask(pass)).text();
    expect(pass.spentUsd()).toBeCloseTo(0.06);
    const refused = await ask(pass);
    expect([refused.status, seen.length]).toEqual([402, 3]);
    reply.body = JSON.stringify({ usage: { cost: 0 } });
    const few = keeper.issue({ ...terms, maxRequests: 2 });
    for (let i = 0; i < 2; i++) await (await ask(few)).text();
    expect((await ask(few)).status).toBe(429);
  });

  it("passes a reply on as it is written, and reads what it cost from the end", async () => {
    reply = { status: 200, type: "text/event-stream", body: ['data: {"choices":[{"delta":{"content":"a"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"b"}}]}\n\n', 'data: {"choices":[],"usage":{"prompt_tokens":2000,"completion_tokens":1000}}\n\n', "data: [DONE]\n\n"] };
    const pass = keeper.issue(terms);
    const res = await ask(pass);
    const reader = res.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); // Arrived before the rest was sent.
    while (!(await reader?.read())?.done) { /* read to the end */ }
    await new Promise((r) => setTimeout(r, 30));
    expect(pass.spentUsd()).toBeCloseTo(0.004); // No cost given, so list prices: 2000 in at $1/M + 1000 out at $2/M.
  });

  it("hands on the provider's own refusals, and says so when it cannot be reached", async () => {
    reply = { status: 429, type: "application/json", body: '{"error":{"message":"slow down"}}' };
    const pass = keeper.issue(terms);
    const res = await ask(pass);
    expect([res.status, await res.text()]).toEqual([429, '{"error":{"message":"slow down"}}']);
    const dead = await ask(keeper.issue({ ...terms, upstream: "http://127.0.0.1:9" }));
    expect(dead.status).toBe(502);
    expect(await dead.text()).not.toContain(REAL);
  });
});

describe("reading the cost of a reply", () => {
  it("prefers what the provider says it charged", () => {
    const prices = { inputUsdPerM: 1, outputUsdPerM: 2 };
    expect(costOf({ cost: 0.5, prompt_tokens: 9e9 }, prices)).toBe(0.5);
    expect(costOf({ input_tokens: 1e6, output_tokens: 1e6 }, prices)).toBe(3);
    for (const odd of [undefined, null, "x", { cost: -1 }, { cost: NaN, prompt_tokens: -5 }, { cost: "1" }]) expect(costOf(odd, prices)).toBe(0);
  });
  it("finds usage in whole replies and in streams, and survives rubbish", () => {
    expect(usageIn('{"usage":{"cost":1}}')).toEqual({ cost: 1 });
    expect(usageIn('{"response":{"usage":{"cost":2}}}')).toEqual({ cost: 2 });
    expect(usageIn(': ping\ndata: {"usage":{"cost":1}}\ndata: {"usage":{"cost":3}}\ndata: [DONE]\n')).toEqual({ cost: 3 });
    expect(usageIn('data: {"usage": broken\n')).toBeUndefined();
    expect(usageIn("")).toBeUndefined();
  });
});
