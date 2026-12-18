import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel, type GenerateContentResponse } from '@google/genai';
import {
  getAdminFirestore,
  isAdminFirestoreQuotaCooldownActive,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
} from './firebase-admin';
import { redactSensitiveText } from './redact';

/**
 * Free-tier-eligible Gemini text models in exact priority / fallback sequence:
 * 1. gemini-3.5-flash-lite (Primary: 500 RPD / 15 RPM)
 * 2. gemini-3.1-flash-lite (Secondary: 500 RPD / 15 RPM)
 * 3. gemini-3.6-flash (Tertiary: 20 RPD / 5 RPM)
 * 4. gemini-3.8-flash (Quaternary: 20 RPD / 5 RPM)
 * 5. gemini-4-hydrogen (Final fallback: 20 RPD / 5 RPM)
 *
 * When any model hits its daily quota, requests immediately switch to the next
 * healthy model in this exact sequence without wasting backoff retries.
 */
export const FREE_TIER_GEMINI_TEXT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
] as const;

export type FreeTierGeminiTextModel =
  (typeof FREE_TIER_GEMINI_TEXT_MODELS)[number];

export type ModelCooldownReason =
  | 'quota'
  | 'daily_quota'
  | 'overload'
  | 'not_found';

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
  if (raw === 'daily_quota') return 'daily_quota';
  return 'quota';
}

function getApiKeyFingerprint(): string {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return 'none';
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 8);
}

const PACIFIC_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function getPacificTimeParts(ms: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = PACIFIC_FORMATTER.formatToParts(new Date(ms));
  const lookup: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      lookup[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return {
    year: lookup.year,
    month: lookup.month,
    day: lookup.day,
    hour: lookup.hour === 24 ? 0 : lookup.hour,
    minute: lookup.minute,
    second: lookup.second,
  };
}

export function getPacificMidnightBoundsMs(nowMs = Date.now()): {
  lastMidnightMs: number;
  nextMidnightMs: number;
} {
  const p = getPacificTimeParts(nowMs);
  const elapsedMs = (p.hour * 3600 + p.minute * 60 + p.second) * 1000 + (nowMs % 1000);
  let lastMidnightMs = nowMs - elapsedMs;
  for (let i = 0; i < 3; i += 1) {
    const check = getPacificTimeParts(lastMidnightMs);
    if (check.hour === 0) break;
    if (check.hour === 23) {
      lastMidnightMs += 3_600_000;
    } else if (check.hour === 1) {
      lastMidnightMs -= 3_600_000;
    } else {
      break;
    }
  }
  let nextMidnightMs = lastMidnightMs + 24 * 3_600_000;
  for (let i = 0; i < 3; i += 1) {
    const check = getPacificTimeParts(nextMidnightMs);
    if (check.hour === 0) break;
    if (check.hour === 23) {
      nextMidnightMs += 3_600_000;
    } else if (check.hour === 1) {
      nextMidnightMs -= 3_600_000;
    } else {
      break;
    }
  }
  return { lastMidnightMs, nextMidnightMs };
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
    const snap = await Promise.race([
      db.collection('systemRuntime').doc('geminiModelCooldowns').get(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ]);
    if (!snap || !snap.exists) return;
    const data = snap.data() as {
      apiKeyFingerprint?: unknown;
      updatedAtMs?: unknown;
      models?: Record<string, Partial<ModelCooldownEntry>>;
    } | undefined;
    if (!data?.models || typeof data.models !== 'object') return;
    if (
      typeof data.apiKeyFingerprint === 'string' &&
      data.apiKeyFingerprint !== getApiKeyFingerprint()
    ) {
      return;
    }
    const { lastMidnightMs, nextMidnightMs } = getPacificMidnightBoundsMs(now);
    if (typeof data.updatedAtMs === 'number' && data.updatedAtMs < lastMidnightMs) {
      return;
    }

    const cooldowns = getCooldownMap();
    for (const model of FREE_TIER_GEMINI_TEXT_MODELS) {
      const remote = data.models[model];
      const reason = normalizeCooldownReason(remote?.reason);
      const maxRemoteRemainingMs =
        reason === 'not_found'
          ? 10 * 60 * 1000
          : reason === 'daily_quota'
            ? Math.min(Math.max(0, nextMidnightMs - now), 30 * 60 * 1000)
            : 5 * 60 * 1000;
      if (
        remote &&
        reason !== 'overload' &&
        typeof remote.cooldownUntilMs === 'number' &&
        remote.cooldownUntilMs > now &&
        maxRemoteRemainingMs > 0
      ) {
        const clampedUntilMs = Math.min(
          remote.cooldownUntilMs,
          now + maxRemoteRemainingMs
        );
        const local = cooldowns.get(model);
        if (!local || clampedUntilMs > local.cooldownUntilMs) {
          cooldowns.set(model, {
            cooldownUntilMs: clampedUntilMs,
            reason,
            lastError:
              typeof remote.lastError === 'string'
                ? remote.lastError
                : 'Remote cooldown',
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
    const apiKeyFingerprint = getApiKeyFingerprint();
    const payload = entry
      ? {
          apiKeyFingerprint,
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
          apiKeyFingerprint,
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

export type GeminiCallerContext = 'planner' | 'execution';

export class GeminiServiceUnavailableError extends Error {
  triedModels: string[];
  retryAfterSeconds: number;
  lastError: unknown;
  callerContext: GeminiCallerContext;

  constructor(params: {
    triedModels: string[];
    retryAfterSeconds: number;
    lastError: unknown;
    callerContext?: GeminiCallerContext;
  }) {
    const context = params.callerContext ?? 'planner';
    super(
      context === 'execution'
        ? 'Our AI service is experiencing heavy traffic right now. Please try again in a few seconds.'
        : 'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.'
    );
    this.name = 'GeminiServiceUnavailableError';
    this.triedModels = params.triedModels;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.lastError = params.lastError;
    this.callerContext = context;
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
  let numCandidate =
    typeof obj.status === 'number'
      ? obj.status
      : typeof obj.statusCode === 'number'
      ? obj.statusCode
      : typeof obj.code === 'number'
      ? obj.code
      : null;

  let textCandidate = [obj.status, obj.code]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase();

  // Google @google/genai ApiError frequently embeds {"error":{"code":503,"status":"UNAVAILABLE"}} in error.message
  const rawMsg = error instanceof Error ? error.message : '';
  const firstBrace = rawMsg.indexOf('{');
  const lastBrace = rawMsg.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(rawMsg.slice(firstBrace, lastBrace + 1)) as {
        error?: { code?: unknown; status?: unknown };
        code?: unknown;
        status?: unknown;
      };
      const jsonCode = parsed?.error?.code ?? parsed?.code;
      const jsonStatus = parsed?.error?.status ?? parsed?.status;
      if (numCandidate === null && typeof jsonCode === 'number') {
        numCandidate = jsonCode;
      }
      if (typeof jsonStatus === 'string') {
        textCandidate = `${textCandidate} ${jsonStatus.toLowerCase()}`.trim();
      }
    } catch {
      // Ignore malformed JSON envelope
    }
  }

  return { statusNum: numCandidate, statusText: textCandidate };
}

export function extractHttpStatusCode(error: unknown): number {
  const { statusNum, statusText } = getStructuredErrorStatus(error);
  if (statusNum !== null && statusNum >= 100 && statusNum <= 599) {
    return statusNum;
  }
  const msg = `${statusText} ${
    error instanceof Error ? error.message : String(error ?? '')
  }`.toLowerCase();
  if (/\b400\b/.test(msg) || msg.includes('invalid_argument') || msg.includes('bad request')) {
    return 400;
  }
  if (/\b401\b/.test(msg) || msg.includes('unauthenticated')) {
    return 401;
  }
  if (
    /\b403\b/.test(msg) ||
    msg.includes('permission_denied') ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid')
  ) {
    return 403;
  }
  if (/\b404\b/.test(msg) || msg.includes('not_found')) {
    return 404;
  }
  if (/\b429\b/.test(msg) || msg.includes('resource_exhausted') || msg.includes('too many requests')) {
    return 429;
  }
  if (/\b503\b/.test(msg) || msg.includes('unavailable') || msg.includes('high demand') || msg.includes('overloaded')) {
    return 503;
  }
  if (/\b504\b/.test(msg) || msg.includes('deadline_exceeded') || msg.includes('gateway timeout')) {
    return 504;
  }
  if (/\b502\b/.test(msg) || msg.includes('bad gateway')) {
    return 502;
  }
  if (/\b500\b/.test(msg) || msg.includes('internal')) {
    return 500;
  }
  return 503;
}

export function isNonRetryableClientOrAuthError(error: unknown): boolean {
  const httpStatus = extractHttpStatusCode(error);
  return httpStatus === 400 || httpStatus === 401 || httpStatus === 403;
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

export function isDailyOrZeroQuotaError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return /per[\s_-]?day|per_model_per_day|permodelperday|requestsperday|\brpd\b|limit:\s*0|daily/i.test(
    raw
  );
}

function parseQuotaCooldown(
  error: unknown,
  nowMs = Date.now()
): {
  delayMs: number;
  reason: 'quota' | 'daily_quota';
} {
  // Check daily quota exhaustion first so any short retryDelay hint inside a
  // daily 429 payload never downgrades a daily exhaustion to a brief RPM pause.
  if (isDailyOrZeroQuotaError(error)) {
    const { nextMidnightMs } = getPacificMidnightBoundsMs(nowMs);
    const msUntilReset = Math.max(5_000, nextMidnightMs - nowMs);
    return {
      delayMs: Math.min(msUntilReset, 30 * 60 * 1000),
      reason: 'daily_quota',
    };
  }

  const raw = error instanceof Error ? error.message : String(error ?? '');

  // Google API errors frequently include "Please retry in 42.5s" or retryDelay:"58s"
  const secMatch =
    raw.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*s/i) ||
    raw.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (secMatch?.[1]) {
    const parsedMs = Math.ceil(Number(secMatch[1]) * 1000) + 1000;
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return {
        delayMs: Math.min(Math.max(parsedMs, 5_000), 90_000),
        reason: 'quota',
      };
    }
  }

  // Brief per-minute RPM/TPM cooldown (~12s) so quick user retries can test recovery
  return { delayMs: 12_000, reason: 'quota' };
}

const OVERLOAD_COOLDOWN_MS = 10_000;
const TIMEOUT_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_RETRIES_PER_MODEL = 3;

export function computeExponentialBackoffMs(
  retryIndex: number,
  baseBackoffMs = 1000,
  maxJitterMs = 500,
  randomFn: () => number = Math.random
): number {
  const base = Math.max(0, baseBackoffMs) * Math.pow(2, retryIndex);
  const jitter = Math.floor(Math.max(0, maxJitterMs) * Math.min(Math.max(randomFn(), 0), 1));
  return base + jitter;
}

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

/**
 * Wraps a single Gemini model invocation with exponential backoff + random jitter
 * (1s, 2s, 4s + 0-500ms) for retryable 503, 429, 500, 502, and 504 errors.
 * Never retries 400 (bad request) or 401/403 (authentication/permission) errors.
 */
function normalizeConfigForModel(
  model: string,
  config: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>['config']
): Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>['config'] {
  if (!config) return config;
  let next = config;
  if (model.startsWith('gemini-4-')) {
    const rest = { ...next };
    delete rest.temperature;
    delete rest.topP;
    delete rest.topK;
    delete rest.candidateCount;
    next = rest;
  }
  if (
    (model === 'gemini-3.1-flash-lite' || model === 'gemini-3.5-flash-lite') &&
    next.thinkingConfig?.thinkingLevel === ThinkingLevel.LOW
  ) {
    return {
      ...next,
      thinkingConfig: {
        ...next.thinkingConfig,
        thinkingLevel: ThinkingLevel.MINIMAL,
      },
    };
  }
  return next;
}

async function invokeGenerateWithOptionalTimeout(
  client: Pick<GoogleGenAI, 'models'>,
  model: string,
  request: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>,
  attemptTimeoutMs?: number
): Promise<GenerateContentResponse> {
  const normalizedConfig = normalizeConfigForModel(model, request.config);
  if (!attemptTimeoutMs || attemptTimeoutMs <= 0) {
    return await client.models.generateContent({
      ...request,
      ...(normalizedConfig ? { config: normalizedConfig } : {}),
      model,
    });
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new Error(
            `{"error":{"code":504,"message":"Model request timed out after ${attemptTimeoutMs}ms.","status":"DEADLINE_EXCEEDED"}}`
          )
        );
      }, attemptTimeoutMs);
    });

    const mergedConfig = normalizedConfig
      ? { ...normalizedConfig, abortSignal: controller.signal }
      : { abortSignal: controller.signal };

    return await Promise.race([
      client.models.generateContent({
        ...request,
        config: mergedConfig,
        model,
      }),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function callGeminiWithExponentialBackoff(params: {
  client: Pick<GoogleGenAI, 'models'>;
  model: string;
  request: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxJitterMs?: number;
  attemptTimeoutMs?: number;
  deadlineMs?: number;
}): Promise<GenerateContentResponse> {
  const maxRetries = params.maxRetries ?? DEFAULT_MAX_RETRIES_PER_MODEL;
  const maxAttempts = maxRetries + 1;
  const baseBackoffMs = params.baseBackoffMs ?? 1000;
  const maxJitterMs = params.maxJitterMs ?? 500;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingBudgetMs =
      typeof params.deadlineMs === 'number'
        ? params.deadlineMs - Date.now()
        : undefined;
    const effectiveTimeoutMs =
      remainingBudgetMs !== undefined && params.attemptTimeoutMs
        ? Math.min(params.attemptTimeoutMs, Math.max(50, remainingBudgetMs))
        : params.attemptTimeoutMs;

    try {
      return await invokeGenerateWithOptionalTimeout(
        params.client,
        params.model,
        params.request,
        effectiveTimeoutMs
      );
    } catch (err) {
      lastError = err;
      const httpStatus = extractHttpStatusCode(err);
      const readableMsg = extractReadableGeminiErrorMessage(err);
      const nonRetryable = isNonRetryableClientOrAuthError(err);
      const notFound = httpStatus === 404 || isModelUnavailableError(err);
      const dailyQuota = isDailyOrZeroQuotaError(err);
      const timedOut = httpStatus === 504;
      const retryableStatus =
        !nonRetryable &&
        !notFound &&
        !dailyQuota &&
        !timedOut &&
        (httpStatus === 429 ||
          httpStatus === 500 ||
          httpStatus === 502 ||
          httpStatus === 503 ||
          isQuotaOrRateLimitError(err) ||
          isTransientOverloadError(err));
      const backoffMs = computeExponentialBackoffMs(
        attempt - 1,
        baseBackoffMs,
        maxJitterMs
      );
      const minHeadroomForRetryMs = params.attemptTimeoutMs
        ? Math.max(
            Math.floor(params.attemptTimeoutMs * 0.75),
            Math.min(params.attemptTimeoutMs, 5_000)
          )
        : 1_000;
      const withinBudgetForRetry =
        typeof params.deadlineMs !== 'number' ||
        Date.now() + backoffMs + minHeadroomForRetryMs < params.deadlineMs;
      const willRetry =
        retryableStatus && attempt < maxAttempts && withinBudgetForRetry;

      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'WARN',
          event: 'GEMINI_ATTEMPT_FAILED',
          httpStatus,
          model: params.model,
          attempt,
          maxAttempts,
          willRetry,
          error: redactSensitiveText(readableMsg, 400),
        })
      );

      // Immediately propagate 400 (bad request) or 401/403 (auth) without retrying or falling back
      if (nonRetryable) {
        throw err;
      }

      // Immediately fall back to next model on 404 model unavailable
      if (notFound) {
        throw err;
      }

      if (!willRetry) {
        throw err;
      }

      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  throw lastError;
}

export async function generateContentWithFallback(
  params: Omit<
    Parameters<GoogleGenAI['models']['generateContent']>[0],
    'model'
  >,
  options?: {
    client?: Pick<GoogleGenAI, 'models'>;
    maxRetriesPerModel?: number;
    baseBackoffMs?: number;
    maxJitterMs?: number;
    attemptTimeoutMs?: number;
    totalBudgetMs?: number;
    callerContext?: GeminiCallerContext;
    overloadRecoveryDelayMs?: number;
  }
): Promise<{ response: GenerateContentResponse; model: string }> {
  const ai = options?.client ?? createGeminiServerClient();
  if (!ai) {
    throw new GeminiKeyMissingError();
  }

  await syncCooldownsFromFirestoreIfStale();

  const cooldowns = getCooldownMap();
  const now = Date.now();
  // Keep ordered high-quota primary-first fallback chain across all healthy Free Tier text models
  const { ready, cooling } = getReadyAndCoolingModels(now, false);

  let candidateModels: string[] = ready;
  if (candidateModels.length === 0) {
    const sequenceIndex = new Map<string, number>(
      FREE_TIER_GEMINI_TEXT_MODELS.map((m, idx) => [m, idx])
    );
    const retryableCooled = [...cooling]
      .filter((c) => {
        if (c.reason === 'not_found' || c.reason === 'daily_quota') return false;
        if (c.reason === 'overload') return true;
        return c.until - now <= 90_000;
      })
      .sort((a, b) => {
        if (a.reason === 'overload' && b.reason !== 'overload') return -1;
        if (b.reason === 'overload' && a.reason !== 'overload') return 1;
        return (
          (sequenceIndex.get(a.model) ?? Number.MAX_SAFE_INTEGER) -
          (sequenceIndex.get(b.model) ?? Number.MAX_SAFE_INTEGER)
        );
      })
      .map((c) => c.model);
    if (retryableCooled.length > 0) {
      candidateModels = retryableCooled;
    } else {
      cooling.sort((a, b) => a.until - b.until);
      const soonestRemainingMs = Math.max(
        5_000,
        (cooling[0]?.until ?? now + 30_000) - now
      );
      throw new GeminiAllModelsExhaustedError({
        triedModels: cooling.map((c) => c.model),
        retryAfterSeconds: Math.max(5, Math.ceil(soonestRemainingMs / 1000)),
        lastError: cooling[0]?.lastError ?? 'All models are cooling down.',
      });
    }
  }

  const triedModels: string[] = [];
  const triedSet = new Set<string>();
  const overloadNonTimeoutModels: string[] = [];
  let lastError: unknown = null;
  let sawQuotaFailure = false;
  let sawOverloadFailure = false;

  const deadlineMs =
    typeof options?.totalBudgetMs === 'number' && options.totalBudgetMs > 0
      ? Date.now() + options.totalBudgetMs
      : undefined;

  const attemptModelChain = async (modelsToTry: string[]) => {
    for (let idx = 0; idx < modelsToTry.length; idx += 1) {
      const model = modelsToTry[idx];
      if (triedSet.has(model)) continue;
      const nowMs = Date.now();
      if (deadlineMs && nowMs >= deadlineMs - 50) {
        break;
      }
      const effectiveAttemptTimeoutMs = options?.attemptTimeoutMs;
      const remainingModels = modelsToTry.length - idx;
      const remainingBudgetMs = deadlineMs ? deadlineMs - nowMs : undefined;
      const perModelSliceMs =
        remainingBudgetMs !== undefined
          ? remainingModels > 1
            ? Math.max(500, Math.floor(remainingBudgetMs / remainingModels))
            : Math.max(500, remainingBudgetMs)
          : undefined;
      const modelDeadlineMs =
        deadlineMs !== undefined && perModelSliceMs !== undefined
          ? Math.min(
              deadlineMs,
              nowMs +
                (effectiveAttemptTimeoutMs &&
                remainingBudgetMs! >= effectiveAttemptTimeoutMs + 500 &&
                remainingModels > 1
                  ? Math.max(
                      Math.min(
                        effectiveAttemptTimeoutMs,
                        Math.floor(
                          remainingBudgetMs! - 1_500 * (remainingModels - 1)
                        )
                      ),
                      perModelSliceMs
                    )
                  : effectiveAttemptTimeoutMs && remainingModels === 1
                    ? Math.min(effectiveAttemptTimeoutMs, remainingBudgetMs!)
                    : perModelSliceMs)
            )
          : undefined;
      triedSet.add(model);
      triedModels.push(model);
      try {
        const response = await callGeminiWithExponentialBackoff({
          client: ai,
          model,
          request: params,
          maxRetries: options?.maxRetriesPerModel,
          baseBackoffMs: options?.baseBackoffMs,
          maxJitterMs: options?.maxJitterMs,
          attemptTimeoutMs: effectiveAttemptTimeoutMs,
          deadlineMs: modelDeadlineMs,
        });

        if (cooldowns.has(model)) {
          cooldowns.delete(model);
          persistCooldownToFirestoreAsync(model, null);
        }

        console.info(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: 'INFO',
            event: 'GEMINI_FALLBACK_SUCCEEDED',
            model,
          })
        );

        return { response, model };
      } catch (err) {
        if (isNonRetryableClientOrAuthError(err)) {
          throw err;
        }

        lastError = err;
        const readableMsg = extractReadableGeminiErrorMessage(err);

        if (isQuotaOrRateLimitError(err)) {
          sawQuotaFailure = true;
          const nowAttemptMs = Date.now();
          const { delayMs, reason } = parseQuotaCooldown(err, nowAttemptMs);
          const entry: ModelCooldownEntry = {
            cooldownUntilMs: nowAttemptMs + delayMs,
            reason,
            lastError: readableMsg,
          };
          cooldowns.set(model, entry);
          persistCooldownToFirestoreAsync(model, entry);
          continue;
        }

        if (isModelUnavailableError(err)) {
          const entry: ModelCooldownEntry = {
            cooldownUntilMs: Date.now() + 60 * 60 * 1000,
            reason: 'not_found',
            lastError: readableMsg,
          };
          cooldowns.set(model, entry);
          persistCooldownToFirestoreAsync(model, entry);
          continue;
        }

        sawOverloadFailure = true;
        const timedOut = extractHttpStatusCode(err) === 504;
        if (!timedOut) {
          overloadNonTimeoutModels.push(model);
        }
        const entry: ModelCooldownEntry = {
          cooldownUntilMs:
            Date.now() + (timedOut ? TIMEOUT_COOLDOWN_MS : OVERLOAD_COOLDOWN_MS),
          reason: 'overload',
          lastError: readableMsg,
        };
        cooldowns.set(model, entry);
        // Do not persist brief overload/timeout states to Firestore so isolated slow PDFs
        // or transient spikes never poison unrelated worker invocations.
      }
    }
    return null;
  };

  const primarySuccess = await attemptModelChain(candidateModels);
  if (primarySuccess) {
    return primarySuccess;
  }

  // If earlier models were cooling down when this call started, check whether any untried
  // model's cooldown has since expired (e.g., while slower models stalled) before giving up.
  if (!deadlineMs || Date.now() < deadlineMs - 1_500) {
    const { ready: newlyReady } = getReadyAndCoolingModels(Date.now(), false);
    const untriedNewlyReady = newlyReady.filter((m) => !triedSet.has(m));
    if (untriedNewlyReady.length > 0) {
      const recovered = await attemptModelChain(untriedNewlyReady);
      if (recovered) {
        return recovered;
      }
    }
  }

  // Optional fast recovery pass when non-timeout models suffered a brief upstream 503 spike
  // and plenty of totalBudgetMs remains. Never re-hammer a model that already hit a 504 timeout.
  if (
    sawOverloadFailure &&
    typeof options?.overloadRecoveryDelayMs === 'number' &&
    options.overloadRecoveryDelayMs > 0 &&
    overloadNonTimeoutModels.length > 0 &&
    (!deadlineMs || deadlineMs - Date.now() >= 4_500)
  ) {
    await new Promise((resolve) =>
      setTimeout(resolve, options.overloadRecoveryDelayMs)
    );
    const recoveryModel = overloadNonTimeoutModels[0];
    if (!deadlineMs || deadlineMs - Date.now() >= 2_500) {
      try {
        const response = await callGeminiWithExponentialBackoff({
          client: ai,
          model: recoveryModel,
          request: params,
          maxRetries: 0,
          baseBackoffMs: options?.baseBackoffMs,
          maxJitterMs: options?.maxJitterMs,
          attemptTimeoutMs: options?.attemptTimeoutMs,
          deadlineMs,
        });
        if (cooldowns.has(recoveryModel)) {
          cooldowns.delete(recoveryModel);
        }
        return { response, model: recoveryModel };
      } catch (recoveryErr) {
        if (isNonRetryableClientOrAuthError(recoveryErr)) {
          throw recoveryErr;
        }
        lastError = recoveryErr;
      }
    }
  }

  const allModelsSet = new Set<string>(triedModels);
  for (const c of cooling) {
    allModelsSet.add(c.model);
  }
  const allTried = Array.from(allModelsSet);

  if (sawOverloadFailure) {
    throw new GeminiServiceUnavailableError({
      triedModels: allTried,
      retryAfterSeconds: 15,
      lastError,
      callerContext: options?.callerContext,
    });
  }

  if (sawQuotaFailure) {
    throw new GeminiAllModelsExhaustedError({
      triedModels: allTried,
      retryAfterSeconds: 30,
      lastError,
    });
  }

  throw new GeminiServiceUnavailableError({
    triedModels: allTried,
    retryAfterSeconds: 15,
    callerContext: options?.callerContext,
    lastError:
      lastError ??
      (options?.callerContext === 'execution'
        ? 'Our AI service is experiencing heavy traffic right now. Please try again in a few seconds.'
        : 'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.'),
  });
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
