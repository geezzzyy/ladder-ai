import type { ModelInfo, ModelStats, Tier } from "./types.js";

/** Typical agentic coding task, used to estimate cost before a model has any history. */
const DEFAULT_INPUT_TOKENS = 500_000;
const DEFAULT_OUTPUT_TOKENS = 20_000;
/**
 * Requests to keep in reserve under the free daily cap, since one attempt can
 * use dozens. Scaled down for small caps: a fixed 60 would exceed the 50-a-day
 * cap of an unfunded OpenRouter account and block free models entirely.
 */
export function freeQuotaHeadroom(cap: number): number {
  return Math.min(60, Math.floor(cap / 5));
}
/** A model needs this many real attempts before its record can get it benched. */
const MIN_ATTEMPTS_TO_BENCH = 5;
const BENCH_BELOW_PASS_RATE = 0.2;

/** Start of the skip reason for a model that could run but is not among its tier's first picks. */
export const STANDBY = "standing by";

export interface Candidate {
  model: ModelInfo;
  tier: string;
  estCostUsd: number;
  /** Smoothed pass rate on this project, 0..1. */
  score: number;
}

export interface Skipped {
  model: string;
  reason: string;
}

export interface PlanInput {
  ladder: Tier[];
  catalog: ModelInfo[];
  allowFree: boolean;
  stats: (model: string) => ModelStats;
  freeRequestsToday: number;
  freeDailyCap: number;
  /** min(per-task budget, what is left of today's budget). */
  budgetUsd: number;
  /** At most this many models of a tier are tried; the rest stand by. */
  perTier?: number;
  /** Optional tier name to start from, for tasks known to be hard. */
  startTier?: string;
}

/**
 * Pure: a tier entry containing "*" stands for every catalogue model it
 * matches, so newly offered models (the free line-up changes weekly) are
 * picked up without editing the config, and a withdrawn one simply drops out.
 */
export function expandModels(entries: string[], catalogIds: string[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.includes("*")) { out.push(entry); continue; }
    const re = new RegExp(`^${entry.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
    const found = catalogIds.filter((id) => re.test(id)).sort();
    // Kept as-is when nothing matches, so the gap is reported instead of vanishing.
    out.push(...(found.length > 0 ? found : [entry]));
  }
  return [...new Set(out)];
}

export function estimateCost(m: ModelInfo, s: ModelStats): number {
  if (m.free) return 0;
  if (s.attempts > 0 && s.avgCostUsd > 0) return s.avgCostUsd;
  return (DEFAULT_INPUT_TOKENS * m.inputUsdPerM + DEFAULT_OUTPUT_TOKENS * m.outputUsdPerM) / 1e6;
}

/** Laplace-smoothed so one lucky or unlucky run does not decide the order. */
export function passScore(s: ModelStats): number {
  return (s.passes + 1) / (s.attempts + 2);
}

/**
 * Decides which models to try and in what order. Pure, so it can be tested
 * and later reused behind an API.
 *
 * Tier order is fixed by the config (cheap before expensive). Inside a tier,
 * models are ordered by how often they have actually passed on this project.
 */
export function plan(input: PlanInput): { candidates: Candidate[]; skipped: Skipped[] } {
  const byId = new Map(input.catalog.map((m) => [m.id, m]));
  const candidates: Candidate[] = [];
  const skipped: Skipped[] = [];

  let tiers = input.ladder;
  if (input.startTier !== undefined) {
    const at = tiers.findIndex((t) => t.name === input.startTier);
    if (at === -1) throw new Error(`unknown tier "${input.startTier}"; tiers are: ${tiers.map((t) => t.name).join(", ")}`);
    tiers = tiers.slice(at);
  }

  for (const tier of tiers) {
    const inTier: Candidate[] = [];
    for (const id of expandModels(tier.models, [...byId.keys()])) {
      const model = byId.get(id);
      const skip = (reason: string): void => void skipped.push({ model: id, reason });
      if (!model) { skip(id.includes("*") ? "no model matches this pattern right now" : "no longer in the provider catalog"); continue; }
      if (!model.usable) { skip(model.unusableReason ?? "not usable"); continue; }
      if (!model.tools) { skip("does not support tool calls"); continue; }
      if ((model.sharesPrompts ?? model.free) && !input.allowFree) {
        skip(model.endpoint ? `endpoint "${model.endpoint.name}" is not marked private, and this project does not allow models that may keep prompts` : "free models are not allowed on this project");
        continue;
      }
      if (model.free && model.provider === "openrouter" && input.freeRequestsToday + freeQuotaHeadroom(input.freeDailyCap) > input.freeDailyCap) {
        skip(`free daily quota nearly used (${input.freeRequestsToday}/${input.freeDailyCap})`);
        continue;
      }
      const s = input.stats(id);
      if (s.attempts >= MIN_ATTEMPTS_TO_BENCH && s.passes / s.attempts < BENCH_BELOW_PASS_RATE) {
        skip(`benched: passed ${s.passes} of ${s.attempts} on this project`);
        continue;
      }
      const estCostUsd = estimateCost(model, s);
      if (estCostUsd > input.budgetUsd) {
        skip(`estimated $${estCostUsd.toFixed(2)} exceeds remaining budget $${input.budgetUsd.toFixed(2)}`);
        continue;
      }
      inTier.push({ model, tier: tier.name, estCostUsd, score: passScore(s) });
    }
    inTier.sort((a, b) => b.score - a.score || a.estCostUsd - b.estCostUsd);
    const limit = input.perTier ?? inTier.length;
    candidates.push(...inTier.slice(0, limit));
    // Untried models score above ones that have failed, so the stand-bys get their turn as records build up.
    for (const c of inTier.slice(limit)) skipped.push({ model: c.model.id, reason: `${STANDBY}: this tier's best ${limit} are tried first` });
  }
  return { candidates, skipped };
}
