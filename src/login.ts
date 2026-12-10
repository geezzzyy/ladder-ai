import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";

const b64url = (b: Buffer): string => b.toString("base64url");

/** Pure: a PKCE pair. The challenge goes in the browser URL; the verifier never leaves this process. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

/** Pure: replaces (or adds) one variable in the text of an env file, leaving the rest alone. */
export function setEnvLine(text: string, name: string, value: string | undefined): string {
  const lines = text.split("\n").filter((l) => !l.startsWith(`${name}=`) && l.length > 0);
  if (value !== undefined) lines.push(`${name}=${value}`);
  return lines.length > 0 ? lines.join("\n") + "\n" : "";
}

/** Stores the key where only this user can read it. Passing undefined removes it. */
export function saveKey(envPath: string, key: string | undefined): void {
  mkdirSync(dirname(envPath), { recursive: true });
  const before = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  writeFileSync(envPath, setEnvLine(before, "OPENROUTER_API_KEY", key), { mode: 0o600 });
  chmodSync(envPath, 0o600); // The mode option is ignored when the file already existed.
}

export interface LoginOptions {
  /** OpenRouter's address; replaceable so tests can stand in for it. */
  baseUrl: string;
  /** Optional spending cap in USD placed on the key OpenRouter creates. */
  limitUsd?: number;
  /** Called with the address the person must open in a browser. */
  onUrl: (url: string) => void;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * "Sign in with OpenRouter" (OAuth with PKCE), so nobody has to copy a key by
 * hand. A one-shot server on this machine receives the code from the browser
 * and swaps it for a key belonging to the person's own OpenRouter account.
 */
export async function loginWithOpenRouter(opts: LoginOptions): Promise<string> {
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(16));

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!url.pathname.startsWith("/callback")) { res.writeHead(404).end(); return; }
      const got = url.searchParams.get("code");
      // The secret in the address stops another page from feeding this server a code of its own. It is
      // part of the address we ask to be sent back to, so it does not depend on the provider repeating it.
      const ok = got !== null && url.pathname === `/callback/${state}`;
      res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><title>ladder</title><body style="font:16px system-ui;margin:3rem"><h1>${ok ? "Connected" : "That did not work"}</h1><p>${ok ? "ladder is connected to OpenRouter. You can close this tab." : "Go back to ladder and try connecting again."}</p></body>`);
      if (!ok) return;
      finish();
      resolve(got);
    });
    const timer = setTimeout(() => { finish(); reject(new Error("timed out waiting for the browser sign-in")); }, opts.timeoutMs);
    const onAbort = (): void => { finish(); reject(new Error("sign-in was cancelled")); };
    const finish = (): void => { clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort); server.close(); server.closeAllConnections(); };
    opts.signal?.addEventListener("abort", onAbort);
    server.on("error", (err) => { finish(); reject(err); });
    // Bound to this machine only; the port is whatever is free.
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const auth = new URL("/auth", opts.baseUrl);
      auth.searchParams.set("callback_url", `http://localhost:${port}/callback/${state}`);
      auth.searchParams.set("code_challenge", challenge);
      auth.searchParams.set("code_challenge_method", "S256");
      auth.searchParams.set("key_label", "ladder");
      if (opts.limitUsd !== undefined) auth.searchParams.set("limit", opts.limitUsd.toFixed(2));
      opts.onUrl(auth.toString());
    });
  });

  const res = await fetch(new URL("/api/v1/auth/keys", opts.baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`OpenRouter refused the sign-in (HTTP ${res.status})`);
  const body = (await res.json()) as { key?: unknown };
  if (typeof body.key !== "string" || body.key.length === 0) throw new Error("OpenRouter did not return a key");
  return body.key;
}
