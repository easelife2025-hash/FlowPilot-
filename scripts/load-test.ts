/**
 * FlowPilot Controlled Staging Load & Concurrency Assessment Harness
 *
 * SAFETY GUARANTEES:
 * - Runs strictly against synthetic local test accounts, synthetic data, and local stubs.
 * - Sends ZERO requests to Google APIs, Gemini APIs, or production Firestore.
 * - Local HTTP probes target only http://127.0.0.1:3000 (isolated dev server).
 *
 * Run with:
 *   node --import ./tests/ts-path-loader.mjs scripts/load-test.ts
 * Optional JSON output:
 *   node --import ./tests/ts-path-loader.mjs scripts/load-test.ts --json=/tmp/fp-load.json
 */
import fs from 'node:fs';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import {
  createSessionToken,
  verifySessionToken,
} from '@/lib/server/session';
import {
  checkRateLimit,
  hashClientIp,
  resetRateLimiterForTests,
} from '@/lib/server/rate-limit';
import {
  recordSecurityAuditLog,
  resetSecurityAuditBufferForTests,
} from '@/lib/server/security-audit';
import { buildDeterministicFallbackPlan } from '@/lib/server/assistant/planner';
import {
  withFirestoreTimeout,
  FirestoreTimeoutError,
} from '@/lib/server/firebase-admin';
import { sendGmailMessageWithSafeRetry } from '@/lib/server/engine/gmail-send-helpers';
import type {
  GoogleConnectionStatus,
  GoogleServiceId,
  PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';

const LEVELS = [10, 50, 100, 250, 500, 1000] as const;
const LOCAL_BASE_URL = process.env.LOAD_TEST_BASE_URL || 'http://127.0.0.1:3000';
const JSON_OUT_ARG = process.argv.find((a) => a.startsWith('--json='));
const JSON_OUT_PATH = JSON_OUT_ARG ? JSON_OUT_ARG.slice('--json='.length) : null;
const SKIP_HTTP = process.argv.includes('--skip-http');
const LABEL =
  process.argv.find((a) => a.startsWith('--label='))?.slice('--label='.length) ||
  'run';

interface LatencyStats {
  count: number;
  errors: number;
  errorPct: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  rps: number;
  wallMs: number;
  extra?: Record<string, number | string | boolean>;
}

interface TierResult {
  concurrency: number;
  cpuPctApprox: number;
  rssMb: number;
  heapUsedMb: number;
  eventLoopP95Ms: number;
  eventLoopP99Ms: number;
  auth: LatencyStats;
  rateLimiter: LatencyStats;
  auditBuffer: LatencyStats;
  aiPlannerFallback: LatencyStats;
  simulatedDb: LatencyStats;
  queueSimulation: LatencyStats;
  concurrentGoogleApi: LatencyStats;
  httpHealth?: LatencyStats;
  httpDashboard?: LatencyStats;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

function computeStats(
  samples: number[],
  errors: number,
  wallMs: number,
  extra?: Record<string, number | string | boolean>
): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const count = sorted.length;
  const safeWall = Math.max(0.001, wallMs);
  return {
    count,
    errors,
    errorPct: count > 0 ? Number(((errors / count) * 100).toFixed(2)) : 0,
    avgMs: count > 0 ? Number((sum / count).toFixed(3)) : 0,
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
    maxMs: count > 0 ? Number(sorted[sorted.length - 1].toFixed(3)) : 0,
    rps: Number(((count / safeWall) * 1000).toFixed(1)),
    wallMs: Number(wallMs.toFixed(1)),
    ...(extra ? { extra } : {}),
  };
}

function makeSyntheticConnections(): Record<
  GoogleServiceId,
  PublicGoogleIntegrationStatus
> {
  const make = (
    serviceId: GoogleServiceId,
    scopes: string[]
  ): PublicGoogleIntegrationStatus => ({
    serviceId,
    status: 'connected' as GoogleConnectionStatus,
    accountEmail: `sim-${serviceId}@example.invalid`,
    selectedAutomationIds: [],
    grantedScopes: scopes,
    hasRefreshToken: true,
  });
  return {
    gmail: make('gmail', [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ]),
    drive: make('drive', ['https://www.googleapis.com/auth/drive.readonly']),
    sheets: make('sheets', [
      'https://www.googleapis.com/auth/spreadsheets.readonly',
      'https://www.googleapis.com/auth/drive.metadata.readonly',
    ]),
    calendar: make('calendar', [
      'https://www.googleapis.com/auth/calendar.readonly',
    ]),
  };
}

const SYNTHETIC_CONNECTIONS = makeSyntheticConnections();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAuthBench(concurrency: number): Promise<LatencyStats> {
  const samples: number[] = [];
  let errors = 0;
  const start = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const uid = `sim_user_${String(i + 1).padStart(4, '0')}`;
      const t0 = performance.now();
      try {
        const token = createSessionToken({
          uid,
          email: `${uid}@example.invalid`,
          emailVerified: true,
          displayName: `Synthetic User ${i + 1}`,
          onboardingCompleted: true,
          signInProvider: 'password',
        });
        const verified = verifySessionToken(token);
        const ipHash = hashClientIp(`10.0.${Math.floor(i / 254)}.${(i % 254) + 1}`);
        if (!verified || verified.uid !== uid || !ipHash) {
          errors += 1;
        }
      } catch {
        errors += 1;
      } finally {
        samples.push(performance.now() - t0);
      }
    })
  );

  return computeStats(samples, errors, performance.now() - start);
}

async function runRateLimiterBench(concurrency: number): Promise<LatencyStats> {
  resetRateLimiterForTests();
  const policies = [
    'auth_session',
    'ai_plan',
    'workflow_run',
    'workflow_test',
    'oauth',
    'oauth_mutate',
    'decision_mutate',
    'api_write',
    'api_read',
    'webhook',
  ] as const;

  for (let i = 0; i < concurrency; i += 1) {
    const uid = `uid:sim_rl_${i}`;
    for (const policy of policies) {
      checkRateLimit({ policy, key: uid });
    }
  }

  const samples: number[] = [];
  let errors = 0;
  let rateLimitedCount = 0;
  const start = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const uid = `uid:sim_rl_${i}`;
      for (let r = 0; r < 3; r += 1) {
        const t0 = performance.now();
        try {
          const res = checkRateLimit({
            policy: r === 0 ? 'api_read' : 'api_write',
            key: uid,
          });
          if (!res.allowed) rateLimitedCount += 1;
        } catch {
          errors += 1;
        } finally {
          samples.push(performance.now() - t0);
        }
      }
    })
  );

  const storeSize =
    (
      globalThis as unknown as {
        __flowpilotRateLimitStore?: Map<string, unknown>;
      }
    ).__flowpilotRateLimitStore?.size ?? 0;

  return computeStats(samples, errors, performance.now() - start, {
    storeBuckets: storeSize,
    rateLimitedCount,
  });
}

async function runAuditBufferBench(concurrency: number): Promise<LatencyStats> {
  resetSecurityAuditBufferForTests();
  const samples: number[] = [];
  let errors = 0;
  const start = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const t0 = performance.now();
      try {
        await recordSecurityAuditLog({
          uid: `sim_audit_${i}`,
          category: 'workflow',
          action: 'synthetic_load_probe',
          outcome: 'allowed',
          summary: `Synthetic event ${i} for memory bound check.`,
          skipFirestore: true,
        });
      } catch {
        errors += 1;
      } finally {
        samples.push(performance.now() - t0);
      }
    })
  );

  const bufferedUsers =
    (
      globalThis as unknown as {
        __flowpilotSecurityAuditBuffer?: Map<string, unknown[]>;
      }
    ).__flowpilotSecurityAuditBuffer?.size ?? 0;

  return computeStats(samples, errors, performance.now() - start, {
    bufferedUsers,
  });
}

async function runAiPlannerFallbackBench(
  concurrency: number
): Promise<LatencyStats> {
  const samples: number[] = [];
  let errors = 0;
  const start = performance.now();

  const prompts = [
    'Find my expense tracker spreadsheet in Google Sheets and email it through Gmail to test@example.invalid with the subject "Expense Tracker". After it\'s sent, send a short thank-you email to the same address.',
    'Create a sample spreadsheet of November expenses with graph, pie diagram and table',
    'Find today\'s invoice emails and save their PDF attachments in Drive',
    'Check my Calendar availability tomorrow',
  ];

  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const t0 = performance.now();
      try {
        const plan = buildDeterministicFallbackPlan({
          message: prompts[i % prompts.length],
          connections: SYNTHETIC_CONNECTIONS,
        });
        if (!plan || plan.steps.length === 0) errors += 1;
      } catch {
        errors += 1;
      } finally {
        samples.push(performance.now() - t0);
      }
    })
  );

  return computeStats(samples, errors, performance.now() - start);
}

async function runSimulatedDbBench(concurrency: number): Promise<LatencyStats> {
  const samples: number[] = [];
  let errors = 0;
  let timedOut = 0;
  const start = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const t0 = performance.now();
      const isRead = i % 2 === 0;
      const isStall = i % 20 === 19; // 5% simulated stall
      const simulatedLatencyMs = isStall
        ? 450
        : isRead
          ? 20 + (i % 16)
          : 35 + (i % 21);
      try {
        await withFirestoreTimeout(
          sleep(simulatedLatencyMs),
          250,
          isRead ? 'sim_db_read' : 'sim_db_write'
        );
      } catch (err) {
        if (err instanceof FirestoreTimeoutError) {
          timedOut += 1;
        }
        errors += 1;
      } finally {
        samples.push(performance.now() - t0);
      }
    })
  );

  return computeStats(samples, errors, performance.now() - start, {
    timeoutsCaught: timedOut,
  });
}

async function runQueueBench(concurrency: number): Promise<LatencyStats> {
  const claimed = new Set<string>();
  const duplicatesBlocked = { count: 0 };
  const waitSamples: number[] = [];
  let errors = 0;
  const start = performance.now();

  const jobs = Array.from({ length: concurrency }, (_, i) => ({
    id: `wf_slot_${Math.floor(i < concurrency * 0.2 ? i / 2 : i)}`,
    enqueuedAtMs: performance.now(),
    txCostMs: 8 + (i % 5),
  }));

  const WORKER_CONCURRENCY = 16;
  let cursor = 0;
  const workers = Array.from({ length: WORKER_CONCURRENCY }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= jobs.length) break;
      const job = jobs[idx];
      try {
        await sleep(job.txCostMs);
        waitSamples.push(performance.now() - job.enqueuedAtMs);
        if (claimed.has(job.id)) {
          duplicatesBlocked.count += 1;
        } else {
          claimed.add(job.id);
        }
      } catch {
        errors += 1;
      }
    }
  });

  await Promise.all(workers);

  return computeStats(waitSamples, errors, performance.now() - start, {
    uniqueClaimed: claimed.size,
    duplicatesBlocked: duplicatesBlocked.count,
    workerConcurrency: WORKER_CONCURRENCY,
  });
}

async function runConcurrentGoogleApiBench(
  concurrency: number
): Promise<LatencyStats> {
  const samples: number[] = [];
  let errors = 0;
  let retries = 0;
  const sentIds = new Set<string>();
  const start = performance.now();

  const effectiveOps = Math.min(concurrency, 120);

  await Promise.all(
    Array.from({ length: effectiveOps }, async (_, i) => {
      const t0 = performance.now();
      let attempts = 0;
      const id = `1a29load${String(i).padStart(8, '0')}`;
      try {
        const res = await sendGmailMessageWithSafeRetry({
          maxAttempts: 3,
          baseDelayMs: 10,
          sleepFn: (ms) => sleep(Math.min(ms, 25)),
          verifyAlreadySent: async () => null,
          sendFn: async () => {
            attempts += 1;
            await sleep(5 + (i % 6));
            if (i % 10 === 0 && attempts === 1) {
              retries += 1;
              return {
                status: 503,
                retryable: true,
                errorMessage: 'Temporary overload',
              };
            }
            return { status: 200, id, retryable: false };
          },
        });
        if (sentIds.has(res.id)) {
          errors += 1;
        }
        sentIds.add(res.id);
      } catch {
        errors += 1;
      } finally {
        samples.push(performance.now() - t0);
      }
    })
  );

  return computeStats(samples, errors, performance.now() - start, {
    simulatedOps: effectiveOps,
    retriesRecovered: retries,
    uniqueSentIds: sentIds.size,
  });
}

async function runHttpBench(
  url: string,
  concurrency: number,
  options?: { cap?: number; timeoutMs?: number }
): Promise<LatencyStats> {
  const effective = Math.min(concurrency, options?.cap ?? concurrency);
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const samples: number[] = [];
  let errors = 0;
  let status429 = 0;
  let status5xx = 0;
  let status200 = 0;
  const start = performance.now();

  await Promise.all(
    Array.from({ length: effective }, async () => {
      const t0 = performance.now();
      try {
        const res = await fetch(url, {
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.arrayBuffer();
        if (res.status === 200) status200 += 1;
        else if (res.status === 429) status429 += 1;
        else if (res.status >= 500) {
          status5xx += 1;
          errors += 1;
        } else {
          errors += 1;
        }
      } catch {
        errors += 1;
      } finally {
        samples.push(performance.now() - t0);
      }
    })
  );

  return computeStats(samples, errors, performance.now() - start, {
    effectiveConcurrency: effective,
    status200,
    status429,
    status5xx,
  });
}

async function runRecoveryScenario(): Promise<{
  failurePhaseErrors: number;
  recoveryPhaseErrors: number;
  recoveryTimeMs: number;
  duplicateCount: number;
}> {
  let healthy = false;
  let failurePhaseErrors = 0;
  let recoveryPhaseErrors = 0;
  const seenIds = new Set<string>();
  let duplicateCount = 0;

  const failOps = Array.from({ length: 10 }, () =>
    sendGmailMessageWithSafeRetry({
      maxAttempts: 2,
      baseDelayMs: 10,
      sleepFn: (ms) => sleep(Math.min(ms, 20)),
      verifyAlreadySent: async () => null,
      sendFn: async () => {
        if (!healthy) {
          return {
            status: 503,
            retryable: true,
            errorMessage: 'Service unavailable',
          };
        }
        return { status: 200, id: '1a29rec00000000', retryable: false };
      },
    }).catch(() => {
      failurePhaseErrors += 1;
      return null;
    })
  );
  await Promise.all(failOps);

  healthy = true;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: 10 }, async (_, i) => {
      const id = `1a29rec${String(i).padStart(8, '0')}`;
      try {
        const res = await sendGmailMessageWithSafeRetry({
          maxAttempts: 3,
          baseDelayMs: 10,
          sleepFn: (ms) => sleep(Math.min(ms, 20)),
          verifyAlreadySent: async () =>
            seenIds.has(id) ? { id, source: 'sent_search' } : null,
          sendFn: async () => ({ status: 200, id, retryable: false }),
        });
        if (seenIds.has(res.id)) duplicateCount += 1;
        seenIds.add(res.id);
      } catch {
        recoveryPhaseErrors += 1;
      }
    })
  );
  const recoveryTimeMs = Number((performance.now() - t0).toFixed(2));

  return {
    failurePhaseErrors,
    recoveryPhaseErrors,
    recoveryTimeMs,
    duplicateCount,
  };
}

async function main() {
  process.env.SESSION_SECRET =
    process.env.SESSION_SECRET || 'staging-synthetic-load-test-secret-key-32ch';

  let httpAvailable = false;
  if (!SKIP_HTTP) {
    try {
      const probe = await fetch(`${LOCAL_BASE_URL}/api/health?probe=live`, {
        signal: AbortSignal.timeout(5_000),
      });
      httpAvailable = probe.status === 200 || probe.status === 429;
    } catch {
      httpAvailable = false;
    }
  }

  const results: TierResult[] = [];
  for (const concurrency of LEVELS) {
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();

    const auth = await runAuthBench(concurrency);
    const rateLimiter = await runRateLimiterBench(concurrency);
    const auditBuffer = await runAuditBufferBench(concurrency);
    const aiPlannerFallback = await runAiPlannerFallbackBench(concurrency);
    const simulatedDb = await runSimulatedDbBench(concurrency);
    const queueSimulation = await runQueueBench(concurrency);
    const concurrentGoogleApi = await runConcurrentGoogleApiBench(concurrency);

    let httpHealth: LatencyStats | undefined;
    let httpDashboard: LatencyStats | undefined;
    if (httpAvailable) {
      httpHealth = await runHttpBench(
        `${LOCAL_BASE_URL}/api/health?probe=live`,
        concurrency,
        { cap: 150, timeoutMs: 15_000 }
      );
      httpDashboard = await runHttpBench(`${LOCAL_BASE_URL}/`, concurrency, {
        cap: 40,
        timeoutMs: 25_000,
      });
    }

    const wallMs = performance.now() - wallStart;
    const cpuDiff = process.cpuUsage(cpuStart);
    const cpuMs = (cpuDiff.user + cpuDiff.system) / 1000;
    const cpuPctApprox = Number(((cpuMs / Math.max(1, wallMs)) * 100).toFixed(1));
    histogram.disable();
    const mem = process.memoryUsage();

    const tier: TierResult = {
      concurrency,
      cpuPctApprox,
      rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
      heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      eventLoopP95Ms: Number((histogram.percentile(95) / 1e6).toFixed(2)),
      eventLoopP99Ms: Number((histogram.percentile(99) / 1e6).toFixed(2)),
      auth,
      rateLimiter,
      auditBuffer,
      aiPlannerFallback,
      simulatedDb,
      queueSimulation,
      concurrentGoogleApi,
      ...(httpHealth ? { httpHealth } : {}),
      ...(httpDashboard ? { httpDashboard } : {}),
    };
    results.push(tier);

    console.log(
      `[load:${LABEL}] c=${concurrency} rss=${tier.rssMb}MB heap=${tier.heapUsedMb}MB cpu=${tier.cpuPctApprox}% el_p95=${tier.eventLoopP95Ms}ms ` +
        `| auth_p95=${auth.p95Ms}ms (${auth.rps}rps) ` +
        `| rl_p95=${rateLimiter.p95Ms}ms buckets=${rateLimiter.extra?.storeBuckets} ` +
        `| audit_users=${auditBuffer.extra?.bufferedUsers} ` +
        `| db_p95=${simulatedDb.p95Ms}ms err=${simulatedDb.errorPct}% ` +
        `| queue_p95=${queueSimulation.p95Ms}ms dups=${queueSimulation.extra?.duplicatesBlocked} ` +
        `| gapi_p95=${concurrentGoogleApi.p95Ms}ms err=${concurrentGoogleApi.errorPct}% retries=${concurrentGoogleApi.extra?.retriesRecovered}` +
        (httpHealth
          ? ` | http_health_p95=${httpHealth.p95Ms}ms 200=${httpHealth.extra?.status200} 429=${httpHealth.extra?.status429}`
          : '') +
        (httpDashboard
          ? ` | http_home_p95=${httpDashboard.p95Ms}ms err=${httpDashboard.errorPct}%`
          : '')
    );
  }

  const recovery = await runRecoveryScenario();
  console.log(
    `[load:${LABEL}] recovery: outage_failures=${recovery.failurePhaseErrors}/10 recovery_failures=${recovery.recoveryPhaseErrors}/10 recovery_ms=${recovery.recoveryTimeMs} dups=${recovery.duplicateCount}`
  );

  resetRateLimiterForTests();
  const satStart = performance.now();
  const satSamples: number[] = [];
  for (let i = 0; i < 12_500; i += 1) {
    const t0 = performance.now();
    checkRateLimit({ policy: 'api_read', key: `uid:sat_${i}` });
    satSamples.push(performance.now() - t0);
  }
  const satStats = computeStats(satSamples, 0, performance.now() - satStart, {
    finalBuckets:
      (
        globalThis as unknown as {
          __flowpilotRateLimitStore?: Map<string, unknown>;
        }
      ).__flowpilotRateLimitStore?.size ?? 0,
  });
  console.log(
    `[load:${LABEL}] rl_saturation(12500_keys): avg=${satStats.avgMs}ms p95=${satStats.p95Ms}ms p99=${satStats.p99Ms}ms max=${satStats.maxMs}ms wall=${satStats.wallMs}ms buckets=${satStats.extra?.finalBuckets}`
  );

  const output = {
    label: LABEL,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    httpAvailable,
    localBaseUrl: LOCAL_BASE_URL,
    levels: results,
    rateLimitSaturation: satStats,
    recovery,
  };

  if (JSON_OUT_PATH) {
    fs.writeFileSync(JSON_OUT_PATH, JSON.stringify(output, null, 2), 'utf8');
    console.log(`[load:${LABEL}] wrote ${JSON_OUT_PATH}`);
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
