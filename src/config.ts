import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isProgramKind } from "./kinds.js";
import { placeOf } from "./places.js";
import { OTHER_RAILS } from "./rails.js";
import { dirname, isAbsolute } from "node:path";
import { DEFAULT_LIMITS, type JobLimits } from "./limits.js";
import type { Config, Endpoint, Hosted, ProjectConfig, Tier } from "./types.js";

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(o: Json, key: string, where: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new Error(`${where}.${key} must be a non-negative number`);
  }
  return v;
}

/** Zero would kill every run at once; a huge value overflows the timer and does the same. */
function minutes(o: Json, key: string): number {
  const v = num(o, key, "config");
  if (v <= 0 || v > 24 * 60) throw new Error(`config.${key} must be more than 0 and at most 1440 (one day)`);
  return v;
}

function strings(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((s): s is string => typeof s === "string" && s.length > 0)) {
    throw new Error(`${where} must be a non-empty list of strings`);
  }
  return v;
}

export function isLocalUrl(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");
}

function parseEndpoints(raw: unknown): Endpoint[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("config.endpoints must be a list");
  const seen = new Set<string>();
  return raw.map((e: unknown, i: number) => {
    const where = `endpoints[${i}]`;
    if (!isObject(e)) throw new Error(`${where} must be an object`);
    // The name becomes a provider id and the first part of every model id.
    if (typeof e.name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(e.name)) throw new Error(`${where}.name must be lower-case letters, digits and dashes, starting with a letter`);
    if (e.name === "opencode" || e.name === "openrouter") throw new Error(`${where}.name "${e.name}" is taken by a built-in provider`);
    if (seen.has(e.name)) throw new Error(`${where}.name "${e.name}" is used twice`);
    seen.add(e.name);
    if (typeof e.baseUrl !== "string" || !URL.canParse(e.baseUrl)) throw new Error(`${where}.baseUrl must be a URL such as http://localhost:11434/v1`);
    const url = new URL(e.baseUrl);
    const local = isLocalUrl(url);
    // Source code travels to this address, so off this machine it must be encrypted.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error(`${where}.baseUrl must use https unless it is on this machine`);
    if (e.apiKeyEnv !== undefined && (typeof e.apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(e.apiKeyEnv))) throw new Error(`${where}.apiKeyEnv must be the NAME of an environment variable, such as MY_SERVER_KEY, never the key itself`);
    if (e.private !== undefined && typeof e.private !== "boolean") throw new Error(`${where}.private must be true or false`);
    if (!Array.isArray(e.models) || e.models.length === 0) throw new Error(`${where}.models must list at least one model`);
    const models = e.models.map((m: unknown, j: number) => {
      const at = `${where}.models[${j}]`;
      if (!isObject(m) || typeof m.id !== "string" || m.id.length === 0 || /\s/.test(m.id)) throw new Error(`${at}.id is required`);
      return {
        id: m.id,
        inputUsdPerM: m.inputUsdPerM === undefined ? 0 : num(m, "inputUsdPerM", at),
        outputUsdPerM: m.outputUsdPerM === undefined ? 0 : num(m, "outputUsdPerM", at),
        context: m.context === undefined ? 0 : num(m, "context", at),
      };
    });
    const endpoint: Endpoint = { name: e.name, baseUrl: e.baseUrl.replace(/\/+$/, ""), private: e.private ?? local, models };
    if (typeof e.apiKeyEnv === "string") endpoint.apiKeyEnv = e.apiKeyEnv;
    return endpoint;
  });
}

/** Validates by hand: a bad config should fail loudly at start, not mid-run after money is spent. */
export function parseConfig(raw: unknown): Config {
  if (!isObject(raw)) throw new Error("config must be an object");
  if (!isObject(raw.budget)) throw new Error("config.budget is required");
  if (!Array.isArray(raw.ladder) || raw.ladder.length === 0) throw new Error("config.ladder must list at least one tier");

  const ladder: Tier[] = raw.ladder.map((t: unknown, i: number) => {
    if (!isObject(t) || typeof t.name !== "string") throw new Error(`ladder[${i}] needs a name`);
    return { name: t.name, models: strings(t.models, `ladder[${i}].models`) };
  });

  const sandbox = raw.sandbox ?? "on";
  if (sandbox !== "on" && sandbox !== "relaxed" && sandbox !== "off") throw new Error('config.sandbox must be "on", "relaxed" or "off"');
  // An empty list is the normal case here, unlike the other lists in the config.
  const allow = raw.sandboxAllowRead ?? [];
  const sandboxAllowRead = Array.isArray(allow) && allow.length === 0 ? [] : strings(allow, "config.sandboxAllowRead");

  return {
    budget: { perTaskUsd: num(raw.budget, "perTaskUsd", "budget"), perDayUsd: num(raw.budget, "perDayUsd", "budget") },
    openRouterFreeDailyRequests: num(raw, "openRouterFreeDailyRequests", "config"),
    attemptTimeoutMinutes: minutes(raw, "attemptTimeoutMinutes"),
    verifyTimeoutMinutes: minutes(raw, "verifyTimeoutMinutes"),
    roundsPerModel: Math.max(1, num(raw, "roundsPerModel", "config")),
    modelsPerTier: raw.modelsPerTier === undefined ? 2 : Math.max(1, Math.floor(num(raw, "modelsPerTier", "config"))),
    sandbox,
    ...(raw.sealAgent === true ? { sealAgent: true } : {}),
    ...(raw.limits !== undefined ? { limits: parseLimits(raw.limits) } : {}),
    ...(raw.hosted !== undefined ? { hosted: parseHosted(raw.hosted) } : {}),
    sandboxAllowRead,
    ladder,
    endpoints: parseEndpoints(raw.endpoints),
    ...(raw.photos !== undefined ? { photos: parsePhotos(raw.photos) } : {}),
  };
}

function parseHosted(raw: unknown): Hosted {
  if (!isObject(raw)) throw new Error("config.hosted must be an object");
  const hosted: Hosted = {
    nairaPerUsd: num(raw, "nairaPerUsd", "config.hosted"),
    margin: raw.margin === undefined ? 1.3 : num(raw, "margin", "config.hosted"),
    freeDailyNaira: num(raw, "freeDailyNaira", "config.hosted"),
    freeDailyTotalNaira: num(raw, "freeDailyTotalNaira", "config.hosted"),
    topUpNaira: [],
    topUpUsd: [2, 10, 20],
    topUpUsdOther: [5, 10, 20],
  };
  if (raw.payments !== undefined) {
    if (raw.payments !== "paystack") throw new Error('config.hosted.payments must be "paystack" or left out');
    hosted.payments = "paystack";
  }
  if (raw.topUpNaira !== undefined) {
    const list = raw.topUpNaira;
    // Whole naira, and not so small that the processor's fee eats it or so large that a slip of the finger hurts.
    if (!Array.isArray(list) || list.length === 0 || list.length > 6 || !list.every((n): n is number => Number.isInteger(n) && n >= 100 && n <= 500_000)) throw new Error("config.hosted.topUpNaira must list up to six whole amounts from 100 to 500000");
    hosted.topUpNaira = list;
  }
  if (raw.chargeUsd !== undefined) {
    if (typeof raw.chargeUsd !== "boolean") throw new Error("config.hosted.chargeUsd must be true or false");
    hosted.chargeUsd = raw.chargeUsd;
  }
  if (raw.topUpUsd !== undefined) {
    const list = raw.topUpUsd;
    // Whole dollars: below one, the processor's fixed fee is most of the payment.
    if (!Array.isArray(list) || list.length === 0 || list.length > 6 || !list.every((n): n is number => Number.isInteger(n) && n >= 1 && n <= 500)) throw new Error("config.hosted.topUpUsd must list up to six whole amounts from 1 to 500");
    hosted.topUpUsd = list;
  }
  if (raw.topUpUsdOther !== undefined) {
    const list = raw.topUpUsdOther;
    if (!Array.isArray(list) || list.length === 0 || list.length > 6 || !list.every((n): n is number => Number.isInteger(n) && n >= 1 && n <= 500)) throw new Error("config.hosted.topUpUsdOther must list up to six whole amounts from 1 to 500");
    hosted.topUpUsdOther = list;
  }
  if (raw.paystackCountries !== undefined) {
    const list = raw.paystackCountries;
    if (!Array.isArray(list) || list.length === 0 || !list.every((c): c is string => placeOf(c) !== undefined)) throw new Error('config.hosted.paystackCountries must list country codes this ladder knows, such as ["NG", "GH", "KE"]');
    hosted.paystackCountries = list.map((c) => c.toUpperCase());
  }
  if (raw.otherPayments !== undefined) {
    const known = Object.keys(OTHER_RAILS);
    if (typeof raw.otherPayments !== "string" || !known.includes(raw.otherPayments)) throw new Error(`config.hosted.otherPayments names a second payment company, and ${known.length > 0 ? `this version knows ${known.join(", ")}` : "none is built into this version yet"}`);
    if (hosted.chargeUsd !== true || hosted.payments !== "paystack") throw new Error('config.hosted.otherPayments needs "payments": "paystack" and "chargeUsd": true: the second company takes dollars from people Paystack is not used for');
    hosted.otherPayments = raw.otherPayments;
  }
  // A rate of zero would make everything free; a margin under 1 sells below cost.
  if (hosted.nairaPerUsd < 100) throw new Error("config.hosted.nairaPerUsd must be today's rate, such as 1600");
  if (hosted.margin < 1 || hosted.margin > 3) throw new Error("config.hosted.margin must be from 1 (at cost) to 3");
  // The same packs in both currencies, with a small one in naira for a first try.
  if (hosted.topUpNaira.length === 0) hosted.topUpNaira = [500, ...[2, 10, 20].map((usd) => Math.round((usd * hosted.nairaPerUsd) / 100) * 100)];
  if (raw.publicUrl !== undefined) {
    if (typeof raw.publicUrl !== "string" || !URL.canParse(raw.publicUrl) || new URL(raw.publicUrl).protocol !== "https:") throw new Error("config.hosted.publicUrl must be an https address, such as https://app.example.com");
    hosted.publicUrl = raw.publicUrl;
  }
  for (const key of ["termsUrl", "privacyUrl"] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    // Shown as a link on the sign-in screen, so it must be a plain https address and nothing cleverer.
    if (typeof v !== "string" || !URL.canParse(v) || new URL(v).protocol !== "https:") throw new Error(`config.hosted.${key} must be an https address`);
    hosted[key] = v;
  }
  if (raw.sitesDomain !== undefined) {
    const d = raw.sitesDomain;
    if (typeof d !== "string" || d.length > 200 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) throw new Error('config.hosted.sitesDomain must be a domain name in small letters, such as "example-sites.com"');
    const app = hosted.publicUrl !== undefined ? new URL(hosted.publicUrl).hostname.toLowerCase() : undefined;
    // Under the app's own name a published page could reach people's sign-in to the app.
    if (app !== undefined && (app === d || app.endsWith(`.${d}`) || d.endsWith(`.${app}`))) throw new Error("config.hosted.sitesDomain must not be the app's own address or part of it: published sites need a separate domain");
    hosted.sitesDomain = d;
  }
  if (raw.sitesIndexed !== undefined) {
    if (typeof raw.sitesIndexed !== "boolean") throw new Error("config.hosted.sitesIndexed must be true or false");
    hosted.sitesIndexed = raw.sitesIndexed;
  }
  if (raw.reportsKeepDays !== undefined) {
    if (typeof raw.reportsKeepDays !== "number" || !Number.isInteger(raw.reportsKeepDays) || raw.reportsKeepDays < 1 || raw.reportsKeepDays > 3650) throw new Error("config.hosted.reportsKeepDays must be a whole number of days, from 1 to 3650");
    hosted.reportsKeepDays = raw.reportsKeepDays;
  }
  if (raw.reportsTo !== undefined) {
    if (typeof raw.reportsTo !== "string" || !/^[^\s@<>"',;:\\]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(raw.reportsTo)) throw new Error("config.hosted.reportsTo must be an email address");
    hosted.reportsTo = raw.reportsTo;
  }
  if (raw.mailFrom !== undefined) {
    if (typeof raw.mailFrom !== "string" || !raw.mailFrom.includes("@")) throw new Error('config.hosted.mailFrom must be a sender, such as "Ladder AI <signin@example.com>"');
    hosted.mailFrom = raw.mailFrom;
  }
  return hosted;
}

function parseLimits(raw: unknown): JobLimits | "off" {
  if (raw === "off") return "off";
  if (!isObject(raw)) throw new Error('config.limits must be "off" or an object such as { "memoryMb": 1536, "cpus": 1, "processes": 512, "diskMb": 500 }');
  const limits = { ...DEFAULT_LIMITS };
  for (const key of ["memoryMb", "cpus", "processes", "diskMb"] as const) {
    if (raw[key] === undefined) continue;
    limits[key] = num(raw, key, "config.limits");
    // Zero would stop every job as it starts.
    if (limits[key] <= 0) throw new Error(`config.limits.${key} must be more than 0`);
  }
  // Below these the agent itself cannot start, and the error would look like a broken model.
  if (limits.memoryMb < 256) throw new Error("config.limits.memoryMb must be at least 256");
  if (limits.processes < 64) throw new Error("config.limits.processes must be at least 64");
  return limits;
}

/** The limits a job runs under: those in the config, or the defaults when the agent is sealed for strangers. */
export function jobLimits(config: Config): JobLimits | undefined {
  if (config.limits === "off") return undefined;
  return config.limits ?? (config.sealAgent === true ? DEFAULT_LIMITS : undefined);
}

function parsePhotos(raw: unknown): NonNullable<Config["photos"]> {
  if (!isObject(raw) || typeof raw.model !== "string" || raw.model.length === 0) throw new Error("config.photos.model must name an OpenRouter image model");
  return { model: raw.model, usdEach: num(raw, "usdEach", "config.photos") };
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

/** Validates the per-machine project registry (name → where it lives and how to check it). */
export function parseProjects(raw: unknown): Record<string, ProjectConfig> {
  if (!isObject(raw)) throw new Error("projects file must be an object");
  const projects: Record<string, ProjectConfig> = {};
  for (const [name, p] of Object.entries(raw)) {
    if (!isObject(p) || typeof p.path !== "string") throw new Error(`projects.${name}.path is required`);
    if (!isAbsolute(p.path)) throw new Error(`projects.${name}.path must be an absolute path`);
    if (typeof p.allowFree !== "boolean") throw new Error(`projects.${name}.allowFree must be true or false`);
    projects[name] = {
      path: p.path,
      verify: strings(p.verify, `projects.${name}.verify`),
      allowFree: p.allowFree,
      linkNodeModules: p.linkNodeModules === true,
      ...(p.managed === true ? { managed: true } : {}),
      ...(typeof p.title === "string" && p.title.trim().length > 0 ? { title: p.title.trim().slice(0, 80) } : {}),
      ...(isProgramKind(p.kind) ? { kind: p.kind } : {}),
    };
  }
  return projects;
}

export function loadProjects(path: string): Record<string, ProjectConfig> {
  if (!existsSync(path)) return {};
  return parseProjects(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

export function saveProjects(path: string, projects: Record<string, ProjectConfig>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(projects, null, 2) + "\n");
}
