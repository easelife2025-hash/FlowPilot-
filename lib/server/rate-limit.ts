import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';

export type RateLimitPolicyId =
  | 'auth_session'
  | 'ai_plan'
  | 'workflow_run'
  | 'workflow_test'
  | 'oauth'
  | 'oauth_mutate'
  | 'decision_mutate'
  | 'api_write'
  | 'api_read'
  | 'webhook';

export interface RateLimitPolicyConfig {
  maxRequests: number;
  windowMs: number;
  label: string;
}

export const RATE_LIMIT_POLICIES: Record<RateLimitPolicyId, RateLimitPolicyConfig> =
  {
    auth_session: {
      maxRequests: 25,
      windowMs: 60_000,
      label: 'authentication requests',
    },
    ai_plan: {
      maxRequests: 15,
      windowMs: 60_000,
      label: 'AI automation planning requests',
    },
    workflow_run: {
      maxRequests: 20,
      windowMs: 60_000,
      label: 'workflow execution requests',
    },
    workflow_test: {
      maxRequests: 20,
      windowMs: 60_000,
      label: 'workflow dry-run tests',
    },
    oauth: {
      maxRequests: 20,
      windowMs: 60_000,
      label: 'Google OAuth connection checks',
    },
    oauth_mutate: {
      maxRequests: 20,
      windowMs: 60_000,
      label: 'Google OAuth connection updates',
    },
    decision_mutate: {
      maxRequests: 40,
      windowMs: 60_000,
      label: 'approval decision updates',
    },
    api_write: {
      maxRequests: 45,
      windowMs: 60_000,
      label: 'workspace write requests',
    },
    api_read: {
      maxRequests: 120,
      windowMs: 60_000,
      label: 'workspace read requests',
    },
    webhook: {
      maxRequests: 90,
      windowMs: 60_000,
      label: 'webhook deliveries',
    },
  };

interface RateLimitBucket {
  timestamps: number[];
  lastSeenMs: number;
}

const MAX_BUCKETS = 50_000;
const HARD_MAX_BUCKETS = 65_000;
const PRUNE_INTERVAL_MS = 5_000;
const STALE_BUCKET_TTL_MS = 5 * 60_000;

declare global {
  var __flowpilotRateLimitStore: Map<string, RateLimitBucket> | undefined;
  var __flowpilotRateLimitLastPruneMs: number | undefined;
}

function getRateLimitStore(): Map<string, RateLimitBucket> {
  if (!globalThis.__flowpilotRateLimitStore) {
    globalThis.__flowpilotRateLimitStore = new Map();
  }
  return globalThis.__flowpilotRateLimitStore;
}

function pruneStoreIfNeeded(nowMs: number): void {
  const store = getRateLimitStore();
  if (store.size < MAX_BUCKETS) return;

  const lastPrune = globalThis.__flowpilotRateLimitLastPruneMs ?? 0;
  if (store.size < HARD_MAX_BUCKETS && nowMs - lastPrune < PRUNE_INTERVAL_MS) {
    return;
  }
  globalThis.__flowpilotRateLimitLastPruneMs = nowMs;

  // Phase 1: remove expired/idle buckets without touching active callers
  for (const [key, bucket] of store.entries()) {
    if (nowMs - bucket.lastSeenMs > STALE_BUCKET_TTL_MS) {
      store.delete(key);
    }
  }

  // Phase 2: only if still over cap, evict least-recently-seen entries down to 85%
  if (store.size >= MAX_BUCKETS) {
    const targetSize = Math.floor(MAX_BUCKETS * 0.85);
    const excess = store.size - targetSize;
    if (excess > 0) {
      let removed = 0;
      for (const key of store.keys()) {
        store.delete(key);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }
}

export function extractClientIp(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = req.headers.get('x-real-ip')?.trim();
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  return forwarded || realIp || cfIp || 'unknown';
}

export function hashClientIp(ip: string): string {
  return crypto
    .createHash('sha256')
    .update(`flowpilot-ip:${ip}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export interface RateLimitCheckResult {
  allowed: boolean;
  policy: RateLimitPolicyId;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export function checkRateLimit(params: {
  policy: RateLimitPolicyId;
  key: string;
  nowMs?: number;
  overrideConfig?: Partial<RateLimitPolicyConfig>;
}): RateLimitCheckResult {
  const baseCfg =
    RATE_LIMIT_POLICIES[params.policy] ?? RATE_LIMIT_POLICIES.api_read;
  const cfg: RateLimitPolicyConfig = {
    maxRequests: params.overrideConfig?.maxRequests ?? baseCfg.maxRequests,
    windowMs: params.overrideConfig?.windowMs ?? baseCfg.windowMs,
    label: params.overrideConfig?.label ?? baseCfg.label,
  };

  const nowMs = params.nowMs ?? Date.now();
  const windowStart = nowMs - cfg.windowMs;
  pruneStoreIfNeeded(nowMs);

  const store = getRateLimitStore();
  const bucketKey = `${params.policy}:${params.key}`;
  const existing = store.get(bucketKey);

  const activeTimestamps = existing
    ? existing.timestamps.filter((ts) => ts > windowStart)
    : [];

  if (activeTimestamps.length >= cfg.maxRequests) {
    const oldest = activeTimestamps[0] ?? nowMs;
    const resetAtMs = oldest + cfg.windowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((resetAtMs - nowMs) / 1000)
    );
    if (existing) {
      store.delete(bucketKey);
    }
    store.set(bucketKey, {
      timestamps: activeTimestamps,
      lastSeenMs: nowMs,
    });
    return {
      allowed: false,
      policy: params.policy,
      limit: cfg.maxRequests,
      remaining: 0,
      resetAtMs,
      retryAfterSeconds,
    };
  }

  activeTimestamps.push(nowMs);
  if (existing) {
    store.delete(bucketKey);
  }
  store.set(bucketKey, {
    timestamps: activeTimestamps,
    lastSeenMs: nowMs,
  });

  const oldestAfter = activeTimestamps[0] ?? nowMs;
  return {
    allowed: true,
    policy: params.policy,
    limit: cfg.maxRequests,
    remaining: Math.max(0, cfg.maxRequests - activeTimestamps.length),
    resetAtMs: oldestAfter + cfg.windowMs,
    retryAfterSeconds: 0,
  };
}

export function buildRateLimitHeaders(
  result: RateLimitCheckResult
): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(Math.ceil(result.resetAtMs / 1000)),
  };
  if (!result.allowed) {
    headers['Retry-After'] = String(result.retryAfterSeconds);
  }
  return headers;
}

export function resolveRateLimitKey(req: NextRequest, uid?: string): string {
  if (uid && uid.trim()) {
    return `uid:${uid.trim()}`;
  }
  return `ip:${hashClientIp(extractClientIp(req))}`;
}

export function resetRateLimiterForTests(): void {
  globalThis.__flowpilotRateLimitStore?.clear();
  globalThis.__flowpilotRateLimitLastPruneMs = undefined;
}
