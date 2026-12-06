import { GoogleGenAI, type GenerateContentResponse } from '@google/genai';

/**
 * Free-tier-eligible Gemini text models ordered by preference.
 * Whenever a model hits quota/rate limits (429 RESOURCE_EXHAUSTED) or is
 * unavailable on the active API key (404 NOT_FOUND), execution automatically
 * fails over to the next healthy model until the original model's cooldown expires.
 */
export const FREE_TIER_GEMINI_TEXT_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
] as const;

export type FreeTierGeminiTextModel =
  (typeof FREE_TIER_GEMINI_TEXT_MODELS)[number];

interface ModelCooldownEntry {
  cooldownUntilMs: number;
  reason: 'quota' | 'not_found';
  lastError: string;
}

const GLOBAL_COOLDOWN_KEY = '__flowpilot_gemini_model_cooldowns__';

function getCooldownMap(): Map<string, ModelCooldownEntry> {
  const globalObj = globalThis as unknown as Record<
    string,
    Map<string, ModelCooldownEntry> | undefined
  >;
  if (!globalObj[GLOBAL_COOLDOWN_KEY]) {
    globalObj[GLOBAL_COOLDOWN_KEY] = new Map<string, ModelCooldownEntry>();
  }
  return globalObj[GLOBAL_COOLDOWN_KEY]!;
}

export function clearGeminiModelCooldownsForTest(): void {
  getCooldownMap().clear();
}

export class GeminiKeyMissingError extends Error {
  constructor() {
    super(
      'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to enable AI features.'
    );
    this.name = 'GeminiKeyMissingError';
  }
}

export class GeminiAllModelsExhaustedError extends Error {
  triedModels: string[];
  retryAfterSeconds: number;
  lastError: unknown;

  constructor(params: {
    triedModels: string[];
    retryAfterSeconds: number;
    lastError: unknown;
  }) {
    super(
      `All free-tier Gemini models (${params.triedModels.join(', ')}) have temporarily reached quota. Please wait ~${params.retryAfterSeconds}s and retry.`
    );
    this.name = 'GeminiAllModelsExhaustedError';
    this.triedModels = params.triedModels;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.lastError = params.lastError;
  }
}

export function createGeminiServerClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function isQuotaOrRateLimitError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error ?? '')
  ).toLowerCase();
  return (
    msg.includes('resource_exhausted') ||
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests')
  );
}

function isModelUnavailableError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error ?? '')
  ).toLowerCase();
  return (
    msg.includes('not_found') ||
    msg.includes('404') ||
    msg.includes('is not found') ||
    msg.includes('no longer available') ||
    msg.includes('not supported for generatecontent')
  );
}

function parseRetryDelayMs(error: unknown): number {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const lower = raw.toLowerCase();

  // Google API errors frequently include "Please retry in 42.5s" or retryDelay:"58s"
  const secMatch =
    raw.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*s/i) ||
    raw.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (secMatch?.[1]) {
    const parsedMs = Math.ceil(Number(secMatch[1]) * 1000) + 2000;
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.min(Math.max(parsedMs, 15_000), 60 * 60 * 1000);
    }
  }

  // Daily or zero-limit free-tier quota errors cool down longer so subsequent
  // requests jump straight to healthy fallback models without wasting latency.
  if (
    lower.includes('perday') ||
    lower.includes('per_day') ||
    lower.includes('limit: 0') ||
    lower.includes('daily')
  ) {
    return 30 * 60 * 1000;
  }

  // Standard per-minute RPM/TPM cooldown (~65s) until quota bucket renews
  return 65_000;
}

function getReadyAndCoolingModels(now: number): {
  ready: string[];
  cooling: { model: string; until: number; reason: 'quota' | 'not_found'; lastError: string }[];
} {
  const cooldowns = getCooldownMap();
  const ready: string[] = [];
  const cooling: {
    model: string;
    until: number;
    reason: 'quota' | 'not_found';
    lastError: string;
  }[] = [];

  for (const model of FREE_TIER_GEMINI_TEXT_MODELS) {
    const entry = cooldowns.get(model);
    if (!entry || now >= entry.cooldownUntilMs) {
      if (entry && now >= entry.cooldownUntilMs) {
        cooldowns.delete(model);
      }
      ready.push(model);
    } else {
      cooling.push({
        model,
        until: entry.cooldownUntilMs,
        reason: entry.reason,
        lastError: entry.lastError,
      });
    }
  }

  return { ready, cooling };
}

function getOrderedCandidateModels(now: number): string[] {
  const { ready } = getReadyAndCoolingModels(now);
  return ready;
}

export async function generateContentWithFallback(
  params: Omit<
    Parameters<GoogleGenAI['models']['generateContent']>[0],
    'model'
  >
): Promise<{ response: GenerateContentResponse; model: string }> {
  const ai = createGeminiServerClient();
  if (!ai) {
    throw new GeminiKeyMissingError();
  }

  const cooldowns = getCooldownMap();
  let { ready, cooling } = getReadyAndCoolingModels(Date.now());

  if (ready.length === 0 && cooling.length > 0) {
    cooling.sort((a, b) => a.until - b.until);
    const soonest = cooling[0];
    const remainingMs = soonest.until - Date.now();
    if (remainingMs > 0 && remainingMs <= 2_500) {
      await new Promise((resolve) => setTimeout(resolve, remainingMs + 100));
      ({ ready, cooling } = getReadyAndCoolingModels(Date.now()));
    }
  }

  if (ready.length === 0) {
    cooling.sort((a, b) => a.until - b.until);
    const soonestRemainingMs = Math.max(
      5_000,
      (cooling[0]?.until ?? Date.now() + 30_000) - Date.now()
    );
    throw new GeminiAllModelsExhaustedError({
      triedModels: cooling.map((c) => c.model),
      retryAfterSeconds: Math.max(5, Math.ceil(soonestRemainingMs / 1000)),
      lastError: cooling[0]?.lastError ?? 'All free-tier Gemini models are cooling down.',
    });
  }

  const triedModels: string[] = [];
  let lastError: unknown = null;
  let sawQuotaFailure = false;

  for (const model of ready) {
    triedModels.push(model);
    try {
      const response = await ai.models.generateContent({
        ...params,
        model,
      });
      // Model succeeded — clear any stale cooldown record
      cooldowns.delete(model);
      return { response, model };
    } catch (err) {
      if (isQuotaOrRateLimitError(err)) {
        sawQuotaFailure = true;
        lastError = err;
        const delayMs = parseRetryDelayMs(err);
        cooldowns.set(model, {
          cooldownUntilMs: Date.now() + delayMs,
          reason: 'quota',
          lastError: err instanceof Error ? err.message : String(err),
        });
        console.info(
          `[Gemini Fallback] Model "${model}" hit quota/rate limit; switching to next model (cooldown ${Math.round(delayMs / 1000)}s).`
        );
        continue;
      }

      if (isModelUnavailableError(err)) {
        lastError = err;
        cooldowns.set(model, {
          cooldownUntilMs: Date.now() + 60 * 60 * 1000,
          reason: 'not_found',
          lastError: err instanceof Error ? err.message : String(err),
        });
        console.info(
          `[Gemini Fallback] Model "${model}" unavailable (404); switching to next model.`
        );
        continue;
      }

      // Non-quota/non-404 errors (e.g., invalid API key 403 or transient network failure) propagate directly
      throw err;
    }
  }

  const allModelsSet = new Set<string>(triedModels);
  for (const c of cooling) {
    allModelsSet.add(c.model);
  }
  const allTriedOrCooling = Array.from(allModelsSet);

  if (sawQuotaFailure || cooling.some((c) => c.reason === 'quota')) {
    let soonestMs = 60_000;
    const currentNow = Date.now();
    for (const model of FREE_TIER_GEMINI_TEXT_MODELS) {
      const entry = cooldowns.get(model);
      if (entry) {
        const remaining = Math.max(5_000, entry.cooldownUntilMs - currentNow);
        if (remaining < soonestMs) soonestMs = remaining;
      }
    }
    throw new GeminiAllModelsExhaustedError({
      triedModels: allTriedOrCooling,
      retryAfterSeconds: Math.max(5, Math.ceil(soonestMs / 1000)),
      lastError,
    });
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('No Gemini model could complete the request.');
}

export function getGeminiModelCooldownSummary(): {
  activeModel: string;
  coolingModels: { model: string; secondsRemaining: number; reason: string }[];
} {
  const now = Date.now();
  const cooldowns = getCooldownMap();
  const ordered = getOrderedCandidateModels(now);
  const coolingModels: {
    model: string;
    secondsRemaining: number;
    reason: string;
  }[] = [];

  for (const model of FREE_TIER_GEMINI_TEXT_MODELS) {
    const entry = cooldowns.get(model);
    if (entry && entry.cooldownUntilMs > now) {
      coolingModels.push({
        model,
        secondsRemaining: Math.ceil((entry.cooldownUntilMs - now) / 1000),
        reason: entry.reason,
      });
    }
  }

  return {
    activeModel: ordered[0] ?? FREE_TIER_GEMINI_TEXT_MODELS[0],
    coolingModels,
  };
}
