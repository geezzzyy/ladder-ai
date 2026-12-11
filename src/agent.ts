import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeyKeeper, type Pass } from "./keykeeper.js";
import { limitText, type JobLimits } from "./limits.js";
import { baseEnv, runProc } from "./proc.js";
import { RELAY_PORT, sealed } from "./seal.js";
import type { ModelInfo, TokenUsage } from "./types.js";

export interface AgentResult {
  status: "ok" | "error" | "timeout" | "over_budget" | "quota";
  tokens: TokenUsage;
  costUsd: number;
  requests: number;
  lastText: string;
  fullText: string;
  errorText: string;
}

/**
 * Permissions for unattended runs. `opencode run --auto` approves everything
 * that is not denied, so the deny list here is the safety boundary: no
 * network, no files outside the workspace, no secrets, and shell access only
 * to the project's own check commands.
 *
 * This is a policy enforced by OpenCode, not an OS sandbox. The test commands
 * still execute model-written code as the current user.
 */
export function buildOpencodeConfig(verifyCommands: string[], model: ModelInfo, sandboxShell?: string, readOnly = false, pass?: Pick<Pass, "baseUrl" | "token">): Record<string, unknown> {
  // Only the project's own checks, matched exactly or with extra arguments
  // (so "npm test" allows "npm test -- file" but not "npm testx"). No git: the
  // copy has no repository. No npx: it downloads and runs packages.
  const bash: Record<string, string> = { "*": "deny" };
  // When only answering a question the agent may look but not touch: no edits, no shell at all.
  for (const cmd of readOnly ? [] : verifyCommands) {
    bash[cmd] = "allow";
    bash[`${cmd} *`] = "allow";
  }

  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    permission: {
      read: { "*": "allow", "*.env": "deny", "*.env.*": "deny", "*.env.example": "allow" },
      // OpenCode's own config is off limits: a planted one could lift these rules on the next round.
      edit: readOnly ? "deny" : { "*": "allow", "node_modules/**": "deny", "**/node_modules/**": "deny", ".git/**": "deny", "opencode.json": "deny", "opencode.jsonc": "deny", ".opencode/**": "deny" },
      glob: "allow",
      grep: "allow",
      list: "allow",
      bash,
      external_directory: "deny",
      webfetch: "deny",
      websearch: "deny",
      task: "deny",
      question: "deny",
    },
  };
  // Every shell command the agent runs goes through the OS sandbox.
  if (sandboxShell !== undefined) config.shell = sandboxShell;
  if (model.provider === "openrouter") {
    // Declared explicitly so a model works even before OpenCode's own model index lists it.
    const orId = model.id.slice("openrouter/".length);
    // With a pass, requests go to the key keeper on this machine, which holds the real key (see keykeeper.ts).
    config.provider = { openrouter: { ...(pass ? { options: { baseURL: pass.baseUrl, apiKey: pass.token } } : {}), models: { [orId]: {} } } };
  }
  if (model.endpoint) {
    const ep = model.endpoint;
    // The real key is never written into this file: a pass stands in for it, or failing that its variable's name.
    const options: Record<string, string> = { baseURL: pass ? pass.baseUrl : ep.baseUrl };
    if (ep.apiKeyEnv !== undefined) options.apiKey = pass ? pass.token : `{env:${ep.apiKeyEnv}}`;
    config.provider = { [ep.name]: { npm: "@ai-sdk/openai-compatible", name: ep.name, options, models: { [ep.modelId]: { name: ep.modelId } } } };
  }
  return config;
}

interface StepFinish {
  tokens: TokenUsage;
  cost: number;
}

function n(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Pure: reads one line of `opencode run --format json` output. */
export function parseEvent(line: string): { step?: StepFinish; text?: string; error?: string } {
  let ev: unknown;
  try {
    ev = JSON.parse(line);
  } catch {
    return {}; // Not JSON: OpenCode occasionally prints plain notices. Safe to ignore.
  }
  if (typeof ev !== "object" || ev === null) return {};
  const e = ev as Record<string, unknown>;
  const part = (typeof e.part === "object" && e.part !== null ? e.part : {}) as Record<string, unknown>;
  if (e.type === "step_finish") {
    const t = (typeof part.tokens === "object" && part.tokens !== null ? part.tokens : {}) as Record<string, unknown>;
    const c = (typeof t.cache === "object" && t.cache !== null ? t.cache : {}) as Record<string, unknown>;
    return {
      step: {
        tokens: { input: n(t.input), output: n(t.output), reasoning: n(t.reasoning), cacheRead: n(c.read), cacheWrite: n(c.write) },
        cost: n(part.cost),
      },
    };
  }
  if (e.type === "text" && typeof part.text === "string") return { text: part.text };
  if (e.type === "error") return { error: JSON.stringify(e.error ?? e).slice(0, 2000) };
  return {};
}

/**
 * Upper-bound cost from list prices, for providers that report cost as 0 on
 * paid models. Cached input is charged at the full input rate on purpose:
 * over-estimating keeps the budget cap safe.
 */
export function priceTokens(model: ModelInfo, t: TokenUsage): number {
  if (model.free) return 0;
  return ((t.input + t.cacheRead + t.cacheWrite) * model.inputUsdPerM + (t.output + t.reasoning) * model.outputUsdPerM) / 1e6;
}

export interface AgentRun {
  model: ModelInfo;
  dir: string;
  prompt: string;
  configPath: string;
  verifyCommands: string[];
  timeoutMs: number;
  /** The run is killed as soon as spend passes this. */
  costCeilingUsd: number;
  /** The run is stopped after this many model requests (free daily quota left). */
  requestCeiling?: number;
  /** An empty folder used as OpenCode's config home, so no global plugins or tools load. */
  isolatedConfigHome: string;
  /** Path to the sandboxed shell wrapper, when sandboxing is on. */
  sandboxShell?: string;
  /** The OpenCode executable; replaceable so tests can use a fake agent. */
  bin: string;
  /** Answer-only: the agent may read the copy but not edit it or run anything. */
  readOnly?: boolean;
  onProgress?: (requests: number, costUsd: number) => void;
  /** Run the agent itself in a box with no network and no files but its copy (see seal.ts). Linux only. */
  seal?: boolean;
  /** Sealed: folders the agent must not see at all (ladder's own records). */
  hide?: string[];
  /** Hold the agent and everything it starts to these limits (see limits.ts). Linux only. */
  limits?: JobLimits;
}

export async function runAgent(run: AgentRun): Promise<AgentResult> {
  // The agent never holds the provider's key. It is given a pass for this one model, this task's budget and this
  // run's time, and the key keeper adds the real key as each request goes out. Whatever a model talks the agent
  // into, or its code reads from the agent's files, the most that can leak is that pass.
  const keyVar = run.model.endpoint?.apiKeyEnv;
  const key = run.model.provider === "openrouter" ? process.env.OPENROUTER_API_KEY : keyVar !== undefined ? process.env[keyVar] : undefined;
  if (!key && run.seal === true) throw new Error("a sealed run has no network, so it needs a model that is reached through a key; this one is not");
  if (!key) {
    writeFileSync(run.configPath, JSON.stringify(buildOpencodeConfig(run.verifyCommands, run.model, run.sandboxShell, run.readOnly === true), null, 2), { mode: 0o600 });
    return runConfigured(run);
  }
  const keeper = new KeyKeeper();
  // Sealed, the agent cannot reach an address on this machine: the keeper listens on a socket file handed into its box.
  const socketDir = `${run.configPath}.door`;
  if (run.seal === true) {
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    await keeper.start({ path: join(socketDir, "k"), reachedAt: `http://127.0.0.1:${RELAY_PORT}` });
  } else await keeper.start();
  try {
    const pass = keeper.issue({
      upstream: run.model.endpoint?.baseUrl ?? `${OPENROUTER_URL}/api/v1`,
      key,
      model: run.model.endpoint?.modelId ?? run.model.id.slice("openrouter/".length),
      // A backstop behind the engine's own count, which stops the run first in the ordinary way.
      capUsd: run.costCeilingUsd * 1.25 + 0.01,
      maxRequests: (run.requestCeiling ?? 400) + 5,
      ttlMs: run.timeoutMs + 60_000,
      inputUsdPerM: Number.isFinite(run.model.inputUsdPerM) ? run.model.inputUsdPerM : 0,
      outputUsdPerM: Number.isFinite(run.model.outputUsdPerM) ? run.model.outputUsdPerM : 0,
    });
    // Sealed, the agent's commands already run inside its box; the second sandbox is for the unsealed case.
    writeFileSync(run.configPath, JSON.stringify(buildOpencodeConfig(run.verifyCommands, run.model, run.seal === true ? undefined : run.sandboxShell, run.readOnly === true, pass), null, 2), { mode: 0o600 });
    return await runConfigured(run, run.seal === true ? socketDir : undefined);
  } finally {
    keeper.stop();
    if (run.seal === true) rmSync(socketDir, { recursive: true, force: true });
  }
}

const OPENROUTER_URL = process.env.LADDER_OPENROUTER_URL ?? "https://openrouter.ai";
const IDLE_MS = Number(process.env.LADDER_IDLE_MS) || 6 * 60_000;

async function runConfigured(run: AgentRun, socketDir?: string): Promise<AgentResult> {
  const env = baseEnv();
  env.OPENCODE_CONFIG = run.configPath;
  // Without this OpenCode would also load opencode.json and .opencode/ from the
  // copy, after ours, letting a tracked or model-written file override the rules.
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  env.XDG_CONFIG_HOME = run.isolatedConfigHome;
  // OpenCode otherwise adds the person's private ~/.claude/CLAUDE.md to what it sends the model,
  // which would hand personal instructions to providers that may log their prompts.
  env.OPENCODE_DISABLE_CLAUDE_CODE = "1";

  const tokens: TokenUsage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let reported = 0;
  let requests = 0;
  let lastText = "";
  /** Every text block the agent wrote; the answer to a question can span several. */
  const allText: string[] = [];
  let errorText = "";
  let stopReason: "over_budget" | "quota" = "over_budget";
  // For the budget cap take the higher figure; a cap should err towards stopping early.
  const cost = (): number => Math.max(reported, priceTokens(run.model, tokens));

  const plain = ["run", "--format", "json", "--auto", "-m", run.model.id, "--dir", run.dir, "--", run.prompt];
  const [bin, args] = socketDir === undefined ? [run.bin, plain]
    : sealed({ workspace: run.dir, writable: [run.isolatedConfigHome], readable: [run.configPath, run.bin], hidden: run.hide ?? [], socketDir }, join(socketDir, "k"), run.bin, plain);
  const res = await runProc(bin, args, {
    cwd: run.dir,
    env,
    timeoutMs: run.timeoutMs,
    // Six minutes of silence is a service that has hung, not a model that is thinking: move on to the next one.
    idleMs: Math.min(run.timeoutMs, IDLE_MS),
    ...(run.limits !== undefined ? { limits: { ...run.limits, watch: [run.dir, run.isolatedConfigHome] } } : {}),
    onLine: (line) => {
      const ev = parseEvent(line);
      if (ev.text !== undefined) { lastText = ev.text; allText.push(ev.text); }
      if (ev.error !== undefined) errorText = ev.error;
      if (ev.step) {
        requests += 1;
        reported += ev.step.cost;
        tokens.input += ev.step.tokens.input;
        tokens.output += ev.step.tokens.output;
        tokens.reasoning += ev.step.tokens.reasoning;
        tokens.cacheRead += ev.step.tokens.cacheRead;
        tokens.cacheWrite += ev.step.tokens.cacheWrite;
        run.onProgress?.(requests, cost());
        if (cost() > run.costCeilingUsd) { stopReason = "over_budget"; return "stop"; }
        if (run.requestCeiling !== undefined && requests >= run.requestCeiling) { stopReason = "quota"; return "stop"; }
      }
    },
  });

  let status: AgentResult["status"] = "ok";
  if (res.limit !== undefined && run.limits !== undefined) { status = "error"; errorText = limitText(res.limit, run.limits); }
  else if (res.aborted) status = stopReason;
  else if (res.timedOut) status = "timeout";
  else if (res.code !== 0 || errorText.length > 0 || requests === 0) {
    status = "error";
    if (errorText.length === 0) errorText = (res.stderr || res.stdout).trim().slice(-2000) || `opencode exited with code ${String(res.code)}`;
  }
  // For the record prefer what the provider says it charged; the list-price
  // figure over-counts cached input and is only a fallback.
  const costUsd = run.model.free ? 0 : reported > 0 ? reported : priceTokens(run.model, tokens);
  return { status, tokens, costUsd, requests, lastText, fullText: allText.join("\n\n").trim(), errorText };
}
