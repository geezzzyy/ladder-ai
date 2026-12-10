import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Keeps a model provider's key away from the thing that uses it.
 *
 * The agent, and whatever a model talks it into, never holds the real key.
 * It gets a pass: good for one model, up to a spending cap, for a limited
 * time. Its requests come here; this adds the real key and sends them on.
 * A stolen pass is worth one task's budget for a few minutes. A stolen key
 * is worth the whole account.
 */

export interface PassTerms {
  /** Where requests are sent on, e.g. https://openrouter.ai/api/v1 */
  upstream: string;
  /** The real key. Never leaves this process except to `upstream`. */
  key: string;
  /** The one model this pass may call, as the provider names it. */
  model: string;
  /** No request is sent on once this much has been spent. */
  capUsd: number;
  maxRequests: number;
  ttlMs: number;
  /** List prices, for when the provider does not say what a request cost. */
  inputUsdPerM: number;
  outputUsdPerM: number;
}

export interface Pass {
  /** What the agent is given in place of the provider's address and key. */
  baseUrl: string;
  token: string;
  spentUsd(): number;
  requests(): number;
  revoke(): void;
}

interface Held extends PassTerms {
  token: Buffer;
  expires: number;
  spent: number;
  count: number;
  open: number;
}

const MAX_BODY = 20 * 1024 * 1024;
const MAX_AT_ONCE = 4;
/** What an agent needs and nothing else: no account, billing or key endpoints. */
const ALLOWED = new Set(["POST /chat/completions", "POST /completions", "POST /responses"]);

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** Pure: what one reply cost, from the usage figures the provider attached to it. */
export function costOf(usage: unknown, terms: Pick<PassTerms, "inputUsdPerM" | "outputUsdPerM">): number {
  if (typeof usage !== "object" || usage === null) return 0;
  const u = usage as Record<string, unknown>;
  if (typeof u.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0) return u.cost;
  return (num(u.prompt_tokens ?? u.input_tokens) * terms.inputUsdPerM + num(u.completion_tokens ?? u.output_tokens) * terms.outputUsdPerM) / 1e6;
}

/** Pure: the usage figures in a reply, whether it came whole or as a stream of events. The last one found wins. */
export function usageIn(body: string): unknown {
  let found: unknown;
  const take = (text: string): void => {
    try {
      const v = JSON.parse(text) as { usage?: unknown; response?: { usage?: unknown } };
      const u = v.usage ?? v.response?.usage;
      if (u !== undefined && u !== null) found = u;
    } catch {
      // Not JSON (a keep-alive comment, "[DONE]"): nothing to read.
    }
  };
  if (body.trimStart().startsWith("{")) take(body);
  else for (const line of body.split("\n")) if (line.startsWith("data:") && line.includes('"usage"')) take(line.slice(5));
  return found;
}

export class KeyKeeper {
  private readonly passes = new Map<string, Held>();
  private server: Server | undefined;
  private port = 0;

  /** Where passes point. Set when the caller reaches this some other way than the address it listens on. */
  private origin = "";

  /**
   * Listens on this machine only. Given a socket file, it listens there
   * instead, for a sealed agent that has no network to reach an address on.
   */
  async start(socket?: { path: string; reachedAt: string }): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => { if (!res.headersSent) this.say(res, 502, "The model service could not be reached."); else res.destroy(); });
    });
    await new Promise<void>((done, fail) => {
      this.server?.once("error", fail);
      if (socket) this.server?.listen(socket.path, done);
      else this.server?.listen(0, "127.0.0.1", done);
    });
    if (socket) this.origin = socket.reachedAt;
    else this.port = (this.server.address() as AddressInfo).port;
  }

  stop(): void {
    this.passes.clear();
    this.server?.closeAllConnections();
    this.server?.close();
  }

  issue(terms: PassTerms): Pass {
    const id = randomBytes(9).toString("hex");
    const token = randomBytes(32).toString("base64url");
    const held: Held = { ...terms, upstream: terms.upstream.replace(/\/+$/, ""), token: Buffer.from(token), expires: Date.now() + terms.ttlMs, spent: 0, count: 0, open: 0 };
    this.passes.set(id, held);
    return { baseUrl: `${this.origin || `http://127.0.0.1:${this.port}`}/${id}`, token, spentUsd: () => held.spent, requests: () => held.count, revoke: () => { this.passes.delete(id); } };
  }

  private say(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message, code: status } }));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const m = /^\/([0-9a-f]{18})(\/[a-z/]+)$/.exec((req.url ?? "").split("?")[0] ?? "");
    const held = m ? this.passes.get(m[1] ?? "") : undefined;
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    // The same answer whether the pass is unknown, wrong or out of date: nothing to learn by guessing.
    if (!m || !held || given.length !== held.token.length || !timingSafeEqual(given, held.token) || Date.now() > held.expires) return this.say(res, 401, "This pass is not valid.");
    if (!ALLOWED.has(`${req.method ?? ""} ${m[2] ?? ""}`)) return this.say(res, 404, "Not available through a pass.");
    if (held.spent >= held.capUsd) return this.say(res, 402, "This task has reached its spending limit.");
    if (held.count >= held.maxRequests) return this.say(res, 429, "This task has used all its requests.");
    if (held.open >= MAX_AT_ONCE) return this.say(res, 429, "Too many requests at once.");

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > MAX_BODY) return this.say(res, 413, "That request is too large.");
      chunks.push(c);
    }
    const body = Buffer.concat(chunks);
    let asked: unknown;
    try {
      asked = (JSON.parse(body.toString("utf8")) as { model?: unknown }).model;
    } catch {
      return this.say(res, 400, "That request could not be read.");
    }
    // A pass is for the one model the task was planned and priced on, not for the dearest one on offer.
    if (asked !== held.model) return this.say(res, 403, "This pass is for a different model.");

    held.count += 1;
    held.open += 1;
    try {
      // If the agent is stopped mid-reply, the request it made is stopped with it: nobody is left to read the rest.
      const gone = new AbortController();
      res.on("close", () => { if (!res.writableEnded) gone.abort(); });
      const upstream = await fetch(held.upstream + (m[2] ?? ""), {
        method: "POST",
        signal: gone.signal,
        headers: { Authorization: `Bearer ${held.key}`, "Content-Type": "application/json", Accept: req.headers.accept ?? "*/*", "X-Title": "Ladder AI" },
        body,
      });
      res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json", "Cache-Control": "no-store" });
      // Passed on as it arrives, so the agent sees the reply being written; a copy of its end is kept to read the cost from.
      let tail = "";
      const text = new TextDecoder();
      if (upstream.body) {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
          res.write(chunk);
          tail = (tail + text.decode(chunk, { stream: true })).slice(-200_000);
        }
      }
      res.end();
      held.spent += costOf(usageIn(tail), held);
    } finally {
      held.open -= 1;
    }
  }
}
