import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { ModelInfo } from "./types.js";

const run = promisify(execFile);
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface Catalog {
  fetchedAt: string;
  models: ModelInfo[];
  /** True when a refresh was attempted and failed, so this is an older saved copy. */
  stale?: boolean;
}

interface OpenRouterModel {
  id: string;
  context_length: number;
  pricing: { prompt: string; completion: string };
  supported_parameters?: string[];
}

function isOpenRouterModel(v: unknown): v is OpenRouterModel {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  const p = m.pricing as Record<string, unknown> | undefined;
  return typeof m.id === "string" && typeof m.context_length === "number" && typeof p?.prompt === "string" && typeof p?.completion === "string";
}

/** Pure: turns the OpenRouter API payload into catalog entries. */
export function parseOpenRouter(payload: unknown, hasKey: boolean): ModelInfo[] {
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error("OpenRouter model list had an unexpected shape");
  return data.filter(isOpenRouterModel).map((m) => {
    const input = Number(m.pricing.prompt) * 1e6;
    const output = Number(m.pricing.completion) * 1e6;
    // A price that is not a plain non-negative number (OpenRouter uses -1 for
    // "varies") cannot be budgeted. NaN would silently defeat every cost check.
    const priced = Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0;
    const info: ModelInfo = {
      id: `openrouter/${m.id}`,
      provider: "openrouter",
      free: priced && input === 0 && output === 0,
      inputUsdPerM: priced ? input : Infinity,
      outputUsdPerM: priced ? output : Infinity,
      context: m.context_length,
      tools: (m.supported_parameters ?? []).includes("tools"),
      usable: hasKey && priced,
    };
    if (!priced) info.unusableReason = "its price is not a fixed amount, so it cannot be budgeted";
    else if (!hasKey) info.unusableReason = "OPENROUTER_API_KEY is not set";
    return info;
  });
}

/** Pure: turns `opencode models` output into entries for OpenCode's built-in models. */
export function parseOpencodeList(stdout: string): ModelInfo[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("opencode/"))
    .map((id) => {
      const free = id.endsWith("-free");
      return {
        id,
        provider: "opencode" as const,
        free,
        // OpenCode does not publish prices in this listing; unknown is treated as unaffordable.
        inputUsdPerM: free ? 0 : Infinity,
        outputUsdPerM: free ? 0 : Infinity,
        context: 0,
        tools: true,
        usable: true,
      };
    });
}

export async function fetchCatalog(hasKey: boolean, opencodeBin = "opencode"): Promise<Catalog> {
  const res = await fetch(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`OpenRouter model list failed: HTTP ${res.status}`);
  const openrouter = parseOpenRouter((await res.json()) as unknown, hasKey);
  const { stdout } = await run(opencodeBin, ["models"], { timeout: 60_000 });
  return { fetchedAt: new Date().toISOString(), models: [...parseOpencodeList(stdout), ...openrouter] };
}

/**
 * Free line-ups and prices change weekly, so the catalog is refreshed daily
 * rather than hardcoded. A stale cache is still used if the refresh fails:
 * better to route on yesterday's prices than to refuse to work offline.
 */
export async function loadCatalog(cachePath: string, hasKey: boolean, force = false, opencodeBin = "opencode"): Promise<Catalog> {
  let cached: Catalog | undefined;
  if (existsSync(cachePath)) {
    try {
      cached = JSON.parse(readFileSync(cachePath, "utf8")) as Catalog;
    } catch {
      cached = undefined; // A half-written cache is simply rebuilt.
    }
  }
  const fresh = cached !== undefined && Date.now() - Date.parse(cached.fetchedAt) < MAX_AGE_MS;
  // Key presence changes usability, so a cache built without a key is not reused once one exists.
  const keyStateMatches = cached?.models.some((m) => m.provider === "openrouter" && m.usable) === hasKey;
  if (cached && fresh && keyStateMatches && !force) return cached;
  try {
    const next = await fetchCatalog(hasKey, opencodeBin);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(next));
    return next;
  } catch (err) {
    if (cached) {
      console.error(`warning: could not refresh model catalog (${(err as Error).message}); using copy from ${cached.fetchedAt}`);
      return { ...cached, stale: true };
    }
    throw err;
  }
}

export interface FreeQuota {
  used: number;
  limit: number;
}

/**
 * Asks OpenRouter how much of today's free-model allowance is used. This is
 * the provider's own count, so it also covers requests made outside ladder
 * (e.g. interactive OpenCode). Returns undefined if it cannot be read, and the
 * caller falls back to counting from the ledger.
 */
export interface Account {
  freeQuota?: FreeQuota;
  /** Prepaid balance in USD: what was bought minus what was used. Paid models need it above zero. */
  creditUsd?: number;
  /** What is left of the spending cap on this key, when it has one. */
  keyLimitLeftUsd?: number;
}

/** Pure: reads OpenRouter's /key and /credits answers. Missing or odd fields are simply left out. */
export function parseAccount(keyBody: unknown, creditsBody: unknown): Account {
  const account: Account = {};
  const k = (keyBody as { data?: { free_model_daily_requests?: { used?: unknown; limit?: unknown }; limit_remaining?: unknown } } | null)?.data;
  const q = k?.free_model_daily_requests;
  if (typeof q?.used === "number" && typeof q.limit === "number") account.freeQuota = { used: q.used, limit: q.limit };
  if (typeof k?.limit_remaining === "number" && Number.isFinite(k.limit_remaining)) account.keyLimitLeftUsd = k.limit_remaining;
  const c = (creditsBody as { data?: { total_credits?: unknown; total_usage?: unknown } } | null)?.data;
  if (typeof c?.total_credits === "number" && typeof c.total_usage === "number") account.creditUsd = c.total_credits - c.total_usage;
  return account;
}

/** What OpenRouter says about the account behind the key. Empty if it cannot be reached. */
export async function fetchAccount(apiKey: string, baseUrl = "https://openrouter.ai"): Promise<Account> {
  const get = async (path: string): Promise<unknown> => {
    try {
      const res = await fetch(`${baseUrl}/api/v1/${path}`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
      return res.ok ? ((await res.json()) as unknown) : null;
    } catch {
      return null; // Offline or slow: the caller falls back to local counts.
    }
  };
  const [keyBody, creditsBody] = await Promise.all([get("key"), get("credits")]);
  return parseAccount(keyBody, creditsBody);
}

export async function fetchFreeQuota(apiKey: string): Promise<FreeQuota | undefined> {
  try {
    const res = await fetch("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: { free_model_daily_requests?: { used?: unknown; limit?: unknown } } };
    const q = body.data?.free_model_daily_requests;
    return typeof q?.used === "number" && typeof q.limit === "number" ? { used: q.used, limit: q.limit } : undefined;
  } catch (err) {
    console.error(`warning: could not read free quota from OpenRouter (${(err as Error).message}); using local count`);
    return undefined;
  }
}
