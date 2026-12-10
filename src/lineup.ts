import type { Account } from "./catalog.js";
import { endpointModels } from "./endpoints.js";
import { estimateCost, expandModels, plan, STANDBY } from "./router.js";
import type { Config, ModelInfo, ModelStats } from "./types.js";

export const NO_KEY_REASON = "OPENROUTER_API_KEY is not set";
export const NO_CREDIT_REASON = "your OpenRouter account has no credit left";

/**
 * Pure: every model ladder could call right now. Adds the user's own
 * endpoints and marks paid OpenRouter models unusable when the account has no
 * credit, so a run moves past them at once instead of waiting for each one to
 * be refused.
 */
export function availableModels(config: Config, catalog: ModelInfo[], env: NodeJS.ProcessEnv, account: Account): ModelInfo[] {
  const noCredit = account.creditUsd !== undefined && account.creditUsd <= 0;
  const marked = catalog.map((m) => (noCredit && m.provider === "openrouter" && !m.free && m.usable ? { ...m, usable: false, unusableReason: NO_CREDIT_REASON } : m));
  return [...marked, ...endpointModels(config.endpoints, env)];
}

/** Why a model is not ready, as a short category an interface can act on. */
export type Blocker = "none" | "needs_key" | "needs_credit" | "not_allowed" | "quota" | "budget" | "gone" | "other";

export interface LineupModel {
  id: string;
  free: boolean;
  /** USD per million tokens; null when unknown. */
  inputUsdPerM: number | null;
  outputUsdPerM: number | null;
  /** What a typical task on this model costs, from its own history where there is any. */
  typicalTaskUsd: number;
  ready: boolean;
  /** Ready, but only tried once the tier's first picks have records to compare against. */
  standby: boolean;
  blocker: Blocker;
  /** One plain sentence; empty when ready. */
  reason: string;
  attempts: number;
  passes: number;
}

export interface Lineup {
  tiers: { name: string; models: LineupModel[] }[];
  ready: number;
  total: number;
  /** The model a task would be given first, or null when none can run. */
  first: string | null;
}

function blockerFor(reason: string): Blocker {
  if (reason === NO_KEY_REASON) return "needs_key";
  if (reason === NO_CREDIT_REASON) return "needs_credit";
  if (reason.includes("not allowed on this project") || reason.includes("not marked private")) return "not_allowed";
  if (reason.includes("quota")) return "quota";
  if (reason.includes("budget")) return "budget";
  if (reason.includes("catalog") || reason.includes("pattern")) return "gone";
  return "other";
}

const finite = (v: number): number | null => (Number.isFinite(v) ? v : null);

/**
 * Pure: the ladder as a person needs to see it: each model, what it costs,
 * and whether it would run on this project right now. Built from the same
 * planner a real run uses, so the list cannot disagree with what happens.
 */
export function buildLineup(input: {
  config: Config;
  models: ModelInfo[];
  allowFree: boolean;
  stats: (model: string) => ModelStats;
  freeRequestsToday: number;
  freeDailyCap: number;
  budgetUsd: number;
}): Lineup {
  const { candidates, skipped } = plan({
    ladder: input.config.ladder, catalog: input.models, allowFree: input.allowFree, stats: input.stats,
    freeRequestsToday: input.freeRequestsToday, freeDailyCap: input.freeDailyCap, budgetUsd: input.budgetUsd, perTier: input.config.modelsPerTier,
  });
  const byId = new Map(input.models.map((m) => [m.id, m]));
  const readyIds = new Set(candidates.map((c) => c.model.id));
  const reasons = new Map(skipped.map((s) => [s.model, s.reason]));
  const tiers = input.config.ladder.map((tier) => ({
    name: tier.name,
    models: expandModels(tier.models, [...byId.keys()]).map((id): LineupModel => {
      const m = byId.get(id);
      const s = input.stats(id);
      const standby = (reasons.get(id) ?? "").startsWith(STANDBY);
      const ready = readyIds.has(id) || standby;
      const reason = ready ? "" : reasons.get(id) ?? "not available";
      return {
        id, free: m?.free ?? false, inputUsdPerM: m ? finite(m.inputUsdPerM) : null, outputUsdPerM: m ? finite(m.outputUsdPerM) : null,
        typicalTaskUsd: m ? finite(estimateCost(m, s)) ?? 0 : 0, ready, standby, blocker: ready ? "none" : blockerFor(reason), reason, attempts: s.attempts, passes: s.passes,
      };
    }),
  }));
  const all = tiers.flatMap((t) => t.models);
  return { tiers, ready: all.filter((m) => m.ready).length, total: all.length, first: candidates[0]?.model.id ?? null };
}

/** Pure: what to tell someone when nothing on the ladder can run, in terms of what they can do about it. */
export function nothingReadyMessage(lineup: Lineup): string {
  const all = lineup.tiers.flatMap((t) => t.models);
  const has = (b: Blocker): boolean => all.some((m) => m.blocker === b);
  const steps: string[] = [];
  if (has("needs_key")) steps.push("connect OpenRouter (ladder login)");
  if (has("needs_credit")) steps.push("add credit to your OpenRouter account at openrouter.ai/credits");
  if (has("not_allowed")) steps.push("or allow free models on this project, if its code is not sensitive");
  if (has("quota")) steps.push("wait for the free daily allowance to reset (midnight UTC)");
  if (has("budget")) steps.push("raise the daily or per-task budget in the config");
  return steps.length > 0 ? `No model can run on this project right now. To fix that: ${steps.join("; ")}.` : "No model can run on this project right now. Run `ladder models` to see why.";
}
