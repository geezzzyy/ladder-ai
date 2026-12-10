import type { Endpoint, ModelInfo } from "./types.js";

/**
 * Pure: the models served by the endpoints in the config, in the same shape
 * as catalogue entries so the router treats them like any other model.
 *
 * These are never cached: they come from the user's own config, and whether a
 * key is present can change between runs.
 */
export function endpointModels(endpoints: Endpoint[], env: NodeJS.ProcessEnv): ModelInfo[] {
  return endpoints.flatMap((ep) =>
    ep.models.map((m) => {
      const hasKey = ep.apiKeyEnv === undefined || (env[ep.apiKeyEnv] ?? "").length > 0;
      const info: ModelInfo = {
        id: `${ep.name}/${m.id}`,
        provider: "custom",
        free: m.inputUsdPerM === 0 && m.outputUsdPerM === 0,
        sharesPrompts: !ep.private,
        inputUsdPerM: m.inputUsdPerM,
        outputUsdPerM: m.outputUsdPerM,
        context: m.context,
        // Cannot be known in advance; a model without tool calls fails its first attempt and gets benched.
        tools: true,
        usable: hasKey,
        endpoint: { name: ep.name, baseUrl: ep.baseUrl, modelId: m.id, ...(ep.apiKeyEnv !== undefined ? { apiKeyEnv: ep.apiKeyEnv } : {}) },
      };
      if (!hasKey) info.unusableReason = `${ep.apiKeyEnv ?? "its key"} is not set`;
      return info;
    }),
  );
}
