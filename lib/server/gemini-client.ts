import { GoogleGenAI, type GenerateContentResponse } from '@google/genai';
import {
  getAdminFirestore,
  isAdminFirestoreQuotaCooldownActive,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
} from './firebase-admin';

/**
 * Free-tier-eligible Gemini text models.
 * Requests rotate across healthy models to balance quota across separate model
 * buckets, and immediately fail over to the next healthy model whenever any
 * model hits quota/rate limits (429 RESOURCE_EXHAUSTED) or is unavailable (404).
 */
export const FREE_TIER_GEMINI_TEXT_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
] as const;

export type FreeTierGeminiTextModel =
  (typeof FREE_TIER_GEMINI_TEXT_MODELS)[number];

export type ModelCooldownReason = 'quota' | 'overload' | 'not_found';

export interface ModelCooldownEntry {
  cooldownUntilMs: number;
  reason: ModelCooldownReason;
  lastError: string;
}

const GLOBAL_COOLDOWN_KEY = '__flowpilot_gemini_model_cooldowns__';
const GLOBAL_RR_CURSOR_KEY = '__flowpilot_gemini_rr_cursor__';
const GLOBAL_COOLDOWN_SYNC_KEY = '__flowpilot_gemini_cooldown_synced_at__';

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

function getNextRoundRobinOffset(): number {
  const globalObj = globalThis as unknown as Record<string, number | undefined>;
  const current = globalObj[GLOBAL_RR_CURSOR_KEY] ?? 0;
  globalObj[GLOBAL_RR_CURSOR_KEY] = (current + 1) % FREE_TIER_GEMINI_TEXT_MODELS.length;
  return current;
}

export function clearGeminiModelCooldownsForTest(): void {
  getCooldownMap().clear();
  const globalObj = globalThis as unknown as Record<string, number | undefined>;
  globalObj[GLOBAL_RR_CURSOR_KEY] = 0;
  globalObj[GLOBAL_COOLDOWN_SYNC_KEY] = 0;
}

function normalizeCooldownReason(raw: unknown): ModelCooldownReason {
  if (raw === 'not_found') return 'not_found';
  if (raw === 'overload') return 'overload';
  return 'quota';
}

async function syncCooldownsFromFirestoreIfStale(): Promise<void> {
  if (process.env.NODE_ENV === 'test') return;
  if (isAdminFirestoreQuotaCooldownActive()) return;
  const globalObj = globalThis as unknown as Record<string, number | undefined>;
  const now = Date.now();
  const lastSync = globalObj[GLOBAL_COOLDOWN_SYNC_KEY] ?? 0;
  if (now - lastSync < 60_000) return;
  globalObj[GLOBAL_COOLDOWN_SYNC_KEY] = now;

  try {
    const db = getAdminFirestore();
    const snap = await db.collection('systemRuntime').doc('geminiModelCooldowns').get();
    if (!snap.exists) return;
    const data = snap.data() as {
      models?: Record<string, Partial<ModelCooldownEntry>>;
    } | undefined;
    if (!data?.models || typeof data.models !== 'object') return;
    const cooldowns = getCooldownMap();
    for (const model of FREE_TIER_GEMINI_TEXT_MODELS) {
      const remote = data.models[model];
      if (
        remote &&
        typeof remote.cooldownUntilMs === 'number' &&
        remote.cooldownUntilMs > now
      ) {
        const local = cooldowns.get(model);
        if (!local || remote.cooldownUntilMs > local.cooldownUntilMs) {
          cooldowns.set(model, {
            cooldownUntilMs: remote.cooldownUntilMs,
            reason: normalizeCooldownReason(remote.reason),
            lastError: typeof remote.lastError === 'string' ? remote.lastError : 'Remote cooldown',
          });
        }
      }
    }
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    }
    // Best-effort sync only; never block Gemini requests if Firestore Admin is unavailable
  }
}

function persistCooldownToFirestoreAsync(
  model: string,
  entry: ModelCooldownEntry | null
): void {
  if (process.env.NODE_ENV === 'test') return;
  if (isAdminFirestoreQuotaCooldownActive()) return;
  try {
    const db = getAdminFirestore();
    const docRef = db.collection('systemRuntime').doc('geminiModelCooldowns');
    const payload = entry
      ? {
          models: {
            [model]: {
              cooldownUntilMs: entry.cooldownUntilMs,
              reason: entry.reason,
              lastError: entry.lastError.slice(0, 240),
            },
          },
          updatedAtMs: Date.now(),
        }
      : {
          models: {
            [model]: { cooldownUntilMs: 0, reason: 'quota', lastError: '' },
          },
          updatedAtMs: Date.now(),
        };
    void docRef.set(payload, { merge: true }).catch((err) => {
      if (isAdminFirestoreQuotaError(err)) {
        markAdminFirestoreQuotaExceeded();
      }
    });
  } catch {
    // Ignore when Firestore Admin isn't initialized
  }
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

export class GeminiServiceUnavailableError extends Error {
  triedModels: string[];
  retryAfterSeconds: number;
  lastError: unknown;

  constructor(params: {
    triedModels: string[];
    retryAfterSeconds: number;
    lastError: unknown;
  }) {
    super(
      `All available Gemini models (${params.triedModels.join(', ')}) are temporarily experiencing high demand. Spikes in demand are usually brief — please wait a few seconds and retry.`
    );
    this.name = 'GeminiServiceUnavailableError';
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

export function extractReadableGeminiErrorMessage(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error ?? '')).trim();
  if (!raw) return 'Temporary Gemini upstream error.';

  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const jsonCandidate = raw.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(jsonCandidate) as {
        error?: { message?: unknown };
        message?: unknown;
      };
      const inner =
        typeof parsed?.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed?.message === 'string'
          ? parsed.message
          : null;
      if (inner && inner.trim().length > 0) {
        return inner.replace(/\s+/g, ' ').trim().slice(0, 260);
      }
    } catch {
      // Fall through to plain-text cleanup when payload is not valid JSON
    }
  }

  return raw
    .replace(/^ApiError:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
}

function getStructuredErrorStatus(error: unknown): {
  statusNum: number | null;
  statusText: string;
} {
  if (!error || typeof error !== 'object') {
    return { statusNum: null, statusText: '' };
  }
  const obj = error as {
    status?: unknown;
    code?: unknown;
    statusCode?: unknown;
  };
  const numCandidate =
    typeof obj.status === 'number'
      ? obj.status
      : typeof obj.statusCode === 'number'
      ? obj.statusCode
      : typeof obj.code === 'number'
      ? obj.code
      : null;
  const textCandidate = [obj.status, obj.code]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  return { statusNum: numCandidate, statusText: textCandidate };
}

export function isQuotaOrRateLimitError(error: unknown): boolean {
  const { statusNum, statusText } = getStructuredErrorStatus(error);
  if (statusNum === 429) return true;
  const msg = `${statusText} ${
    error instanceof Error ? error.message : String(error ?? '')
  }`.toLowerCase();
  return (
    msg.includes('resource_exhausted') ||
    /\b429\b/.test(msg) ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests')
  );
}

export function isModelUnavailableError(error: unknown): boolean {
  const { statusNum, statusText } = getStructuredErrorStatus(error);
  if (statusNum === 404) return true;
  const msg = `${statusText} ${
    error instanceof Error ? error.message : String(error ?? '')
  }`.toLowerCase();
  return (
    msg.includes('not_found') ||
    /\b404\b/.test(msg) ||
    msg.includes('is not found') ||
    msg.includes('no longer available') ||
    msg.includes('not supported for generatecontent')
  );
}

export function isTransientOverloadError(error: unknown): boolean {
  const { statusNum, statusText } = getStructuredErrorStatus(error);
  if (
    statusNum === 500 ||
    statusNum === 502 ||
    statusNum === 503 ||
    statusNum === 504
  ) {
    return true;
  }
  const msg = `${statusText} ${
    error instanceof Error ? error.message : String(error ?? '')
  }`.toLowerCase();
  return (
    /\b(500|502|503|504)\b/.test(msg) ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('service unavailable') ||
    msg.includes('bad gateway') ||
    msg.includes('gateway timeout') ||
    msg.includes('deadline_exceeded') ||
    msg.includes('internal error') ||
    msg.includes('"status":"internal"') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('eai_again') ||
    msg.includes('socket hang up')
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

const OVERLOAD_COOLDOWN_MS = 15_000;

export function selectRoundRobinCandidateModels(
  cooldowns: Map<string, ModelCooldownEntry>,
  now: number,
  rotationOffset = 0
): {
  ready: string[];
  cooling: {
    model: string;
    until: number;
    reason: ModelCooldownReason;
    lastError: string;
  }[];
} {
  const total = FREE_TIER_GEMINI_TEXT_MODELS.length;
  const ready: string[] = [];
  const cooling: {
    model: string;
    until: number;
    reason: ModelCooldownReason;
    lastError: string;
  }[] = [];

  for (let i = 0; i < total; i += 1) {
    const model = FREE_TIER_GEMINI_TEXT_MODELS[(rotationOffset + i) % total];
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

function getReadyAndCoolingModels(now: number, advanceRotation = false): {
  ready: string[];
  cooling: {
    model: string;
    until: number;
    reason: ModelCooldownReason;
    lastError: string;
  }[];
} {
  const offset = advanceRotation ? getNextRoundRobinOffset() : 0;
  return selectRoundRobinCandidateModels(getCooldownMap(), now, offset);
}

export async function generateContentWithFallback(
  params: Omit<
    Parameters<GoogleGenAI['models']['generateContent']>[0],
    'model'
  >,
  options?: {
    client?: Pick<GoogleGenAI, 'models'>;
    retryDelayMs?: number;
  }
): Promise<{ response: GenerateContentResponse; model: string }> {
  const ai = options?.client ?? createGeminiServerClient();
  if (!ai) {
    throw new GeminiKeyMissingError();
  }

  await syncCooldownsFromFirestoreIfStale();

  const cooldowns = getCooldownMap();
  let { ready, cooling } = getReadyAndCoolingModels(Date.now(), true);

  if (ready.length === 0 && cooling.length > 0) {
    cooling.sort((a, b) => a.until - b.until);
    const soonest = cooling[0];
    const remainingMs = soonest.until - Date.now();
    if (remainingMs > 0 && remainingMs <= 3_500) {
      await new Promise((resolve) => setTimeout(resolve, remainingMs + 150));
      ({ ready, cooling } = getReadyAndCoolingModels(Date.now(), false));
    }
  }

  // If no model is strictly outside cooldown, probe models that only had a brief
  // 503/overload spike rather than locking out an explicit user retry.
  let candidateModels = ready;
  if (candidateModels.length === 0) {
    const overloadCooled = [...cooling]
      .filter((c) => c.reason === 'overload')
      .sort((a, b) => a.until - b.until)
      .map((c) => c.model);

    if (overloadCooled.length > 0) {
      candidateModels = overloadCooled;
    } else {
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
  }

  const triedModels: string[] = [];
  const overloadModelsToRetry: string[] = [];
  let lastError: unknown = null;
  let sawQuotaFailure = false;
  let sawOverloadFailure = false;

  const tryModel = async (
    model: string
  ): Promise<
    | { ok: true; response: GenerateContentResponse }
    | { ok: false; kind: 'quota' | 'not_found' | 'overload'; err: unknown }
  > => {
    try {
      const response = await ai.models.generateContent({
        ...params,
        model,
      });
      if (cooldowns.has(model)) {
        cooldowns.delete(model);
        persistCooldownToFirestoreAsync(model, null);
      }
      return { ok: true, response };
    } catch (err) {
      if (isQuotaOrRateLimitError(err)) {
        const delayMs = parseRetryDelayMs(err);
        const entry: ModelCooldownEntry = {
          cooldownUntilMs: Date.now() + delayMs,
          reason: 'quota',
          lastError: extractReadableGeminiErrorMessage(err),
        };
        cooldowns.set(model, entry);
        persistCooldownToFirestoreAsync(model, entry);
        console.info(
          `[Gemini Fallback] Model "${model}" hit quota/rate limit; switching to next model (cooldown ${Math.round(delayMs / 1000)}s).`
        );
        return { ok: false, kind: 'quota', err };
      }

      if (isModelUnavailableError(err)) {
        const entry: ModelCooldownEntry = {
          cooldownUntilMs: Date.now() + 60 * 60 * 1000,
          reason: 'not_found',
          lastError: extractReadableGeminiErrorMessage(err),
        };
        cooldowns.set(model, entry);
        persistCooldownToFirestoreAsync(model, entry);
        console.info(
          `[Gemini Fallback] Model "${model}" unavailable (404); switching to next model.`
        );
        return { ok: false, kind: 'not_found', err };
      }

      if (isTransientOverloadError(err)) {
        const entry: ModelCooldownEntry = {
          cooldownUntilMs: Date.now() + OVERLOAD_COOLDOWN_MS,
          reason: 'overload',
          lastError: extractReadableGeminiErrorMessage(err),
        };
        cooldowns.set(model, entry);
        persistCooldownToFirestoreAsync(model, entry);
        console.info(
          `[Gemini Fallback] Model "${model}" temporarily unavailable/overloaded (503); switching to next model.`
        );
        return { ok: false, kind: 'overload', err };
      }

      // Non-transient client/auth errors (e.g. 403 API key invalid, 400 malformed request) propagate immediately
      throw err;
    }
  };

  for (const model of candidateModels) {
    triedModels.push(model);
    const attempt = await tryModel(model);
    if (attempt.ok) {
      return { response: attempt.response, model };
    }
    lastError = attempt.err;
    if (attempt.kind === 'quota') {
      sawQuotaFailure = true;
    } else if (attempt.kind === 'overload') {
      sawOverloadFailure = true;
      overloadModelsToRetry.push(model);
    }
  }

  // If every available model hit a transient 503/overload spike on the first pass,
  // wait briefly and do one quick retry pass (starting with the alternate model).
  if (overloadModelsToRetry.length > 0) {
    const waitMs = options?.retryDelayMs ?? 900;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    const retryOrder = [...overloadModelsToRetry].reverse();
    for (const model of retryOrder) {
      const attempt = await tryModel(model);
      if (attempt.ok) {
        return { response: attempt.response, model };
      }
      lastError = attempt.err;
      if (attempt.kind === 'quota') {
        sawQuotaFailure = true;
      } else if (attempt.kind === 'overload') {
        sawOverloadFailure = true;
      }
    }
  }

  const allModelsSet = new Set<string>(triedModels);
  for (const c of cooling) {
    allModelsSet.add(c.model);
  }
  const allTriedOrCooling = Array.from(allModelsSet);

  let soonestMs = 15_000;
  const currentNow = Date.now();
  for (const model of FREE_TIER_GEMINI_TEXT_MODELS) {
    const entry = cooldowns.get(model);
    if (entry) {
      const remaining = Math.max(5_000, entry.cooldownUntilMs - currentNow);
      if (remaining < soonestMs) soonestMs = remaining;
    }
  }

  if (sawOverloadFailure) {
    throw new GeminiServiceUnavailableError({
      triedModels: allTriedOrCooling,
      retryAfterSeconds: Math.max(5, Math.ceil(soonestMs / 1000)),
      lastError,
    });
  }

  if (sawQuotaFailure || cooling.some((c) => c.reason === 'quota')) {
    throw new GeminiAllModelsExhaustedError({
      triedModels: allTriedOrCooling,
      retryAfterSeconds: Math.max(5, Math.ceil(soonestMs / 1000)),
      lastError,
    });
  }

  throw new Error(extractReadableGeminiErrorMessage(lastError));
}

export function getGeminiModelCooldownSummary(): {
  activeModel: string;
  coolingModels: { model: string; secondsRemaining: number; reason: string }[];
} {
  const now = Date.now();
  const cooldowns = getCooldownMap();
  const { ready } = getReadyAndCoolingModels(now, false);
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
    activeModel: ready[0] ?? FREE_TIER_GEMINI_TEXT_MODELS[0],
    coolingModels,
  };
}
