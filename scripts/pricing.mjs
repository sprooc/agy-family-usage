/**
 * Model enum mapping and equivalent API pricing (USD per 1M tokens).
 *
 * Unknown future model IDs are preserved as `model_<id>` (or raw string) and
 * priced using a conservative default fallback rate locally. The server also
 * maintains an authoritative hot-reloadable `models_catalog.json` so new models
 * only require updating server data without updating the client plugin.
 */

export const MODEL_ENUM_MAP = {
  // Gemini 4 / 3.x / 2.5 series (verified from Antigravity binary descriptors)
  1400: 'claude-sonnet-4-5',
  1401: 'claude-sonnet-4-5',
  1402: 'claude-sonnet-5-5',
  1403: 'claude-opus-5-5',
  1420: 'gemini-3.1-flash-lite',
  1427: 'gemini-3.1-flash-lite',
  1432: 'gemini-4-hydrogen',
  1465: 'gemini-3.8-flash',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1530: 'gemini-4-argon',
  1531: 'gemini-4-neon',
  1532: 'gemini-3.8-flash',
  1537: 'gemini-4-carbon',
  1669: 'gemini-4-hydrogen',
};

// Standard public API pricing in USD per 1,000,000 tokens
export const DEFAULT_PRICING_PER_M = {
  'gemini-4-hydrogen': {
    displayName: 'Gemini 4 Hydrogen',
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    thought: 7.5,
  },
  'gemini-4-argon': {
    displayName: 'Gemini 4 Argon',
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    thought: 20.0,
  },
  'gemini-4-neon': {
    displayName: 'Gemini 4 Neon',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.15,
    thought: 15.0,
  },
  'gemini-4-carbon': {
    displayName: 'Gemini 4 Carbon',
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    thought: 20.0,
  },
  'gemini-3.8-flash': {
    displayName: 'Gemini 3.8 Flash',
    input: 0.75,
    output: 3.75,
    cacheRead: 0.075,
    thought: 3.75,
  },
  'gemini-3.1-pro': {
    displayName: 'Gemini 3.1 Pro',
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2,
    thought: 12.0,
  },
  'gemini-3.1-flash-lite': {
    displayName: 'Gemini 3.1 Flash Lite',
    input: 0.25,
    output: 1.5,
    cacheRead: 0.025,
    thought: 1.5,
  },
  'gemini-2.5-pro': {
    displayName: 'Gemini 2.5 Pro',
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    thought: 10.0,
  },
  'gemini-2.5-flash': {
    displayName: 'Gemini 2.5 Flash',
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03,
    thought: 2.5,
  },
  'claude-sonnet-4-5': {
    displayName: 'Claude Sonnet 4.5',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    thought: 15.0,
  },
  'claude-sonnet-5-5': {
    displayName: 'Claude Sonnet 5.5',
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    thought: 10.0,
  },
  'claude-opus-5-5': {
    displayName: 'Claude Opus 5.5',
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    thought: 20.0,
  },
};

export const FALLBACK_RATE = {
  displayName: 'Unknown Model',
  input: 1.25,
  output: 10.0,
  cacheRead: 0.125,
  thought: 10.0,
};

/**
 * Resolves a numeric model enum (and optional cached server catalog) to a canonical model key.
 * @param {number|string} modelIdOrName
 * @param {number|null} apiProvider
 * @param {object|null} serverCatalog
 * @returns {string}
 */
export function resolveModelKey(modelIdOrName, apiProvider = null, serverCatalog = null) {
  if (typeof modelIdOrName === 'string' && modelIdOrName.trim()) {
    const raw = modelIdOrName.trim();
    const alias = serverCatalog?.enum_aliases?.[raw];
    return alias || raw;
  }
  const num = Number(modelIdOrName);
  if (!Number.isFinite(num) || num <= 0) {
    return 'unknown-model';
  }
  const numKey = String(num);
  if (serverCatalog?.enum_aliases?.[numKey]) {
    return serverCatalog.enum_aliases[numKey];
  }
  if (MODEL_ENUM_MAP[num]) {
    return MODEL_ENUM_MAP[num];
  }
  // Preserve numeric enum ID so server-side catalog updates can resolve it retroactively
  // without needing a client plugin upgrade.
  if (apiProvider === 26) {
    return `vertex-model-${num}`;
  }
  return `model-${num}`;
}

/**
 * Estimates equivalent API cost in USD for token counts.
 * @param {string} modelKey
 * @param {{input_tokens:number, output_tokens:number, cache_read_tokens:number, thought_tokens:number}} tokens
 * @param {object|null} serverCatalog
 * @returns {number}
 */
export function estimateUsd(modelKey, tokens, serverCatalog = null) {
  const catalogRate = serverCatalog?.models?.[modelKey];
  const rate = catalogRate
    ? {
        input: Number(catalogRate.input ?? FALLBACK_RATE.input),
        output: Number(catalogRate.output ?? FALLBACK_RATE.output),
        cacheRead: Number(catalogRate.cache_read ?? FALLBACK_RATE.cacheRead),
        thought: Number(catalogRate.thought ?? catalogRate.output ?? FALLBACK_RATE.thought),
      }
    : DEFAULT_PRICING_PER_M[modelKey] || FALLBACK_RATE;

  const usd =
    ((tokens.input_tokens || 0) * rate.input +
      (tokens.output_tokens || 0) * rate.output +
      (tokens.cache_read_tokens || 0) * rate.cacheRead +
      (tokens.thought_tokens || 0) * rate.thought) /
    1_000_000;

  return Math.round(usd * 1_000_000) / 1_000_000;
}
