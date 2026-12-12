/** Shared shapes. Kept dependency-free so the router can later run as a service. */
import type { JobLimits } from "./limits.js";

export interface ModelInfo {
  /** OpenCode model id, e.g. "openrouter/deepseek/deepseek-v4.1-flash-1017". */
  id: string;
  provider: "opencode" | "openrouter" | "custom";
  /** Costs nothing to call. */
  free: boolean;
  /**
   * Whether whoever runs the model may keep or train on prompts, which a
   * project must opt into. When absent it follows `free`: public free tiers do.
   */
  sharesPrompts?: boolean;
  /** Set for a model served by an endpoint from the config instead of a built-in provider. */
  endpoint?: { name: string; baseUrl: string; modelId: string; apiKeyEnv?: string };
  /** USD per million tokens. Infinity when the price is unknown, so it is never auto-routed. */
  inputUsdPerM: number;
  outputUsdPerM: number;
  context: number;
  tools: boolean;
  /** False when the model exists but cannot be called right now (e.g. no API key). */
  usable: boolean;
  unusableReason?: string;
}

export interface Tier {
  name: string;
  models: string[];
}

export interface ProjectConfig {
  path: string;
  /** Shell commands that must all exit 0 for an attempt to count as passed. */
  verify: string[];
  /** Free endpoints may log or train on prompts, so this is opt-in per project. */
  allowFree: boolean;
  /** Symlink the project's node_modules into the workspace instead of reinstalling. */
  linkNodeModules?: boolean;
  /**
   * Ladder looks after this project's history: it was started by ladder, or
   * handed over by someone who does not use git. Each change that is kept
   * becomes a save point. Left out: the history is the owner's own business.
   */
  managed?: boolean;
  /** The name as the person wrote it ("Mama's Kitchen"). The key it is filed under is a plainer form that never changes. */
  title?: string;
  /** Set for a program ladder started: which language it is, and so how it is run. Left out for web pages and for folders brought from elsewhere. */
  kind?: "python" | "node";
}

export interface EndpointModel {
  id: string;
  inputUsdPerM: number;
  outputUsdPerM: number;
  context: number;
}

/**
 * Any server that speaks the OpenAI chat API: a local Ollama or vLLM, a
 * machine on the office network, or compute someone else lends.
 */
export interface Endpoint {
  /** Short name; its models are listed in the ladder as "<name>/<model id>". */
  name: string;
  baseUrl: string;
  /** Name of the environment variable holding the key, when the server wants one. */
  apiKeyEnv?: string;
  /**
   * True when you trust the operator with any project's code (your own
   * machine). False means only projects that allow prompt-keeping models use it.
   */
  private: boolean;
  models: EndpointModel[];
}

export interface Config {
  budget: { perTaskUsd: number; perDayUsd: number };
  openRouterFreeDailyRequests: number;
  attemptTimeoutMinutes: number;
  verifyTimeoutMinutes: number;
  roundsPerModel: number;
  /**
   * How many models of one tier a task tries before moving up. Without a
   * limit, a tier with a dozen free models would all be tried in turn before
   * any stronger one got a chance.
   */
  modelsPerTier: number;
  /**
   * "on": model-written code runs inside the OS sandbox, and ladder refuses to
   * run where none is available. "off" must be chosen explicitly.
   */
  /**
   * "on": model-written code may do only what is named (the default).
   * "relaxed": the older rules, for a project whose checks need more.
   * "off": no confinement at all.
   */
  sandbox: "on" | "relaxed" | "off";
  /** Seal the agent itself, for a machine that runs other people's requests (Linux only; see seal.ts). */
  sealAgent?: boolean;
  /**
   * What one job may use of the machine (Linux only; see limits.ts). Left out, a sealed
   * agent gets the default limits and an unsealed one none; "off" must be chosen explicitly.
   */
  limits?: JobLimits | "off";
  /** Set to run ladder for other people, each with an account (see accounts.ts). Money is in naira. */
  hosted?: Hosted;
  /** Extra absolute paths that sandboxed checks may read. */
  sandboxAllowRead: string[];
  ladder: Tier[];
  endpoints: Endpoint[];
  /** The image model that makes photos, and roughly what one picture costs on it. */
  photos?: { model: string; usdEach: number };
}

export type Outcome = "passed" | "failed" | "error" | "timeout" | "over_budget" | "no_changes" | "interrupted" | "quota" | "answered";

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AttemptRecord {
  ts: string;
  runId: string;
  project: string;
  task: string;
  model: string;
  tier: string;
  free: boolean;
  outcome: Outcome;
  costUsd: number;
  tokens: TokenUsage;
  /** Model requests made (one per agent step); what free daily caps count. */
  requests: number;
  seconds: number;
  rounds: number;
  /** A pass in which the model changed test scripts, runner config, snapshots or existing tests. */
  suspect?: boolean;
}

export interface ModelStats {
  attempts: number;
  passes: number;
  avgCostUsd: number;
}

export interface Hosted {
  /** What a dollar of model use costs in naira today. */
  nairaPerUsd: number;
  /** What people are charged over cost: 1.3 is cost plus 30%. Never below 1. */
  margin: number;
  /** What each person may use a day without paying. */
  freeDailyNaira: number;
  /** What everyone's free use together may cost in a day; past it only paid balances are spent. */
  freeDailyTotalNaira: number;
  /** The https address people reach it at, when a proxy in front adds the encryption. */
  publicUrl?: string;
  /** Who sign-in emails come from, e.g. "Ladder AI <signin@example.com>". */
  mailFrom?: string;
  /** Set to "paystack" to let people add money. Left out: nobody can pay, and balances stay as they are. */
  payments?: "paystack";
  /** The amounts offered, in naira. Left out: ₦500, and what $2, $10 and $20 come to at nairaPerUsd. */
  topUpNaira: number[];
  /** Set to charge people outside Nigeria in US dollars (Paystack must have dollars enabled for the business). Left out: everyone pays in naira. */
  chargeUsd?: boolean;
  /** The amounts offered in dollars. */
  topUpUsd: number[];
  /**
   * A second company to take payments from people outside `paystackCountries`, so that the service does not
   * rest on Paystack alone. Needs chargeUsd. Left out: everyone pays through Paystack.
   */
  otherPayments?: string;
  /** The amounts that second company offers, in dollars. Larger at the bottom: such companies take a fixed fee from every payment. */
  topUpUsdOther: number[];
  /** Country codes whose people pay through Paystack when there is a second company. Left out: Africa. */
  paystackCountries?: string[];
  /** Where the terms of use and the privacy policy can be read; shown on the sign-in screen. */
  termsUrl?: string;
  privacyUrl?: string;
  /**
   * Set to let people publish. Each site is served at its own name under this
   * domain (mama-put.example-sites.com), which must be a different registered
   * domain from the app's: published pages are strangers' pages.
   */
  sitesDomain?: string;
  /** Whether search engines may list published sites. Left out: they are asked not to. */
  sitesIndexed?: boolean;
  /** How many days reports about published sites are kept. Left out: 365. */
  reportsKeepDays?: number;
  /** Where reports about published sites are emailed. Left out: they are only kept, for "ladder reports". */
  reportsTo?: string;
}
