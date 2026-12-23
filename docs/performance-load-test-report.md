# FlowPilot Controlled Performance, Concurrency & Load-Test Report

**Date:** 2026-12-23  
**Harness:** `/scripts/load-test.ts` (`node --import ./tests/ts-path-loader.mjs scripts/load-test.ts`)  
**Regression Tests:** `/tests/load-resilience.test.ts`  
**Raw Results:** `/tmp/fp-load-after.json` (and baseline captured from first run)

---

## 1. Environment, Safety & Scope Disclaimers

- **Environment:** Isolated local staging container (4,096 MB RAM, 0 MB swap) running the local FlowPilot Next.js dev server (`http://127.0.0.1:3000`). No separate hosted staging GCP/Vercel cluster or live Google OAuth client credentials exist in this container (`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` are unset).
- **Zero Production or External Quota Impact:** All load tests used synthetic user IDs (`sim_user_0001`–`sim_user_1000`), synthetic OAuth connection descriptors (`@example.invalid`), and in-process stubs for Firestore and Gmail network calls. **Zero** uncontrolled requests were sent to Google APIs, Gemini APIs, or production Firestore.
- **Simulated Users vs. Real Users:**
  - **Simulated users** below represent concurrent async callers inside the isolated Node harness executing real FlowPilot code paths (`session.ts`, `rate-limit.ts`, `security-audit.ts`, `planner.ts` deterministic fallback, `firebase-admin.ts` `withFirestoreTimeout`, `gmail-send-helpers.ts` `sendGmailMessageWithSafeRetry`) plus bounded HTTP probes against local `next dev`.
  - **Real users** additionally incur live Firebase Auth token verification, Firestore network RTT + billing/quota contention, Google OAuth token refresh calls, Gmail/Drive/Sheets/Calendar API quotas, Gemini API latency/RPM/TPM limits, and multi-instance production SSR.
- **Honest Capacity Statement:** These tests **do not** prove support for 1,000 **real** concurrent users on the current single-instance / default-cron deployment. See Section 5 for exact demonstrated capacity and Section 6 for required infrastructure upgrades.

---

## 2. Bottlenecks Identified & Fixed

| # | Area | Bottleneck Found | Fix Applied | Verified Impact |
|---|---|---|---|---|
| 1 | Auth / Session (`lib/server/session.ts`) | `getSessionSecret()` recomputed `SHA-256(SESSION_SECRET)` on every sign/verify call. | Cached the derived `Buffer` keyed by the raw env string so rotation still takes effect immediately. | `c=50` auth RPS: `9,917` → `25,751` (+160%); `c=500`: `16,766` → `26,123` (+56%); `c=1000`: `25,144` → `30,146` (+20%). |
| 2 | Rate Limiter (`lib/server/rate-limit.ts`) | `MAX_BUCKETS = 10,000` (reached at 1,000 users × 10 policies) triggered an `O(N)` full-Map prune scan on **every request** and prematurely evicted live active buckets (`8,500` left out of `12,500`). | Raised `MAX_BUCKETS` to `50,000` (`HARD_MAX_BUCKETS = 65,000`), throttled pruning (`PRUNE_INTERVAL_MS = 5,000`), switched updates to true LRU order (`delete` + `set`), and evicted expired entries first. | `12,500`-key saturation: `8,500` → **`12,500` active buckets retained** (`p95 = 0.001ms`, `p99 = 0.002ms`, `wall = 14.8ms`). |
| 3 | Security Audit Buffer (`lib/server/security-audit.ts`) | Total unique users in `globalThis.__flowpilotSecurityAuditBuffer` was unbounded (memory leak risk on long-lived servers), and Firestore `.set()` / `.get()` had no timeout guard. | Added `MAX_BUFFERED_USERS = 500` with LRU eviction and wrapped Firestore reads/writes in `withFirestoreTimeout(..., 4_000, ...)`. | `c=1000` unique users: `1,000` → **`500` buffered users** (bounded memory). |
| 4 | Health Liveness Probe (`app/api/health/route.ts`) | `GET /api/health?probe=live` shared the per-IP `api_read` limiter (`120 req/min/IP`), causing uptime monitors and NATted users to hit `429 RATE_LIMITED`. | Served lightweight `?probe=live` before `enforceRateLimit(req, 'api_read')`. Kept full readiness check (`GET /api/health`) rate-limited. | `c=100`: `200=59 / 429=41` → **`200=100 / 429=0`**; `c=250/500/1000` (cap 150): `200=0 / 429=150` → **`200=150 / 429=0`**. |
| 5 | Workflow Queue Claiming (`lib/server/engine/runner.ts`) | `enqueueWorkflowExecution` active-queue check had no timeout; `claimAndProcessQueue` ran serial `await db.runTransaction(...)` per candidate. | Wrapped active-queue read in `withFirestoreTimeout(..., 5_000, ...)`; replaced serial claim loop with bounded-parallel claiming (`CLAIM_CONCURRENCY = 4`) using synchronous `remainingBudget` reservation so `claimedJobs.length <= maxJobs` is preserved. | Bounded fail-fast enqueue & up to 4× claim parallelism without over-claiming. *(Live Firestore tx latency was not load-tested against prod.)* |

*Note on security invariants:* All auth HMAC validation, UID scoping, CSRF origin checks, approval gates, `auth_session` IP throttling (`25/min/IP`), and `redactSensitiveText` sanitization were preserved unchanged.

---

## 3. Before vs. After Highlights (Baseline → After Fixes)

| Metric | Baseline | After Fixes | Change |
|---|---:|---:|---|
| Auth token round-trip + IP hash RPS (`c=50`) | 9,916.9 RPS (`p95 0.236ms`) | **25,750.6 RPS (`p95 0.044ms`)** | +159.7% RPS |
| Auth token round-trip + IP hash RPS (`c=500`) | 16,766.2 RPS (`p95 0.097ms`) | **26,123.3 RPS (`p95 0.069ms`)** | +55.8% RPS |
| Auth token round-trip + IP hash RPS (`c=1000`) | 25,143.5 RPS (`p95 0.079ms`) | **30,145.9 RPS (`p95 0.053ms`)** | +19.9% RPS |
| Rate limiter active buckets at 12,500 keys | 8,500 (4,000 evicted!) | **12,500 (0 evicted)** | 100% retained |
| Audit buffer unique users at `c=1000` | 1,000 (unbounded) | **500 (LRU capped)** | -50% bounded |
| `GET /api/health?probe=live` at `c=100` | 59 × `200`, 41 × `429` | **100 × `200`, 0 × `429`** | 0% false 429 |
| `GET /api/health?probe=live` at `c=250/500/1000` (150 req burst) | 0 × `200`, 150 × `429` | **150 × `200`, 0 × `429`** | 0% false 429 |
| Recovery after simulated Gmail 503 outage | *Harness arg bug threw `TypeError`* | **10/10 fail fast; 0/10 recovery errors; 0 dups; `0.23ms`** | Fixed harness + verified |

---

## 4. Full Results by Simulated Concurrency Tier (After Fixes)

### Process & System Resources (Harness Process)

| Sim. Users | RSS (MB) | Heap Used (MB) | Approx. CPU % | Event Loop P95 (ms) | Event Loop P99 (ms) |
|---:|---:|---:|---:|---:|---:|
| 10 | 250.0 | 44.3 | 9.9% | 11.67 | 26.39 |
| 50 | 255.1 | 50.2 | 13.1% | 10.88 | 13.36 |
| 100 | 257.8 | 58.7 | 16.1% | 10.85 | 14.15 |
| 250 | 264.8 | 56.8 | 19.1% | 11.21 | 29.41 |
| 500 | 265.4 | 49.0 | 10.6% | 10.85 | 13.47 |
| 1,000 | 269.8 | 48.3 | 29.5% | 11.11 | 15.62 |

### 1. Auth (`createSessionToken` + `verifySessionToken` + `hashClientIp`)

| Sim. Users | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RPS | Error % |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 0.342 | 0.137 | 1.815 | 1.815 | 2,793.8 | 0% |
| 50 | 0.037 | 0.033 | 0.044 | 0.178 | 25,750.6 | 0% |
| 100 | 0.044 | 0.032 | 0.106 | 0.155 | 22,043.0 | 0% |
| 250 | 0.049 | 0.032 | 0.121 | 0.236 | 19,677.8 | 0% |
| 500 | 0.037 | 0.031 | 0.069 | 0.123 | 26,123.3 | 0% |
| 1,000 | 0.032 | 0.028 | 0.053 | 0.111 | 30,145.9 | 0% |

### 2. Local HTTP Liveness & Dashboard (`http://127.0.0.1:3000`, `next dev` SSR)

*Note: Local `next dev` runs a single unclustered development server with runtime compilation; production `next start` / serverless SSR will behave differently. Liveness probes were capped at 150 concurrent requests and `/` SSR at 40 concurrent requests to protect the 4 GB container from OOM.*

| Sim. Users | Health Avg / P50 / P95 / P99 (ms) | Health RPS (200 / 429) | Home `/` Avg / P50 / P95 / P99 (ms) | Home RPS | Error % |
|---:|---:|---:|---:|---:|---:|
| 10 | 134.3 / 146.5 / 150.2 / 150.2 | 64.3 (10 / 0) | 8,060.2 / 8,060.0 / 8,061.1 / 8,061.1 *(cold compile)* | 1.2 | 0% |
| 50 | 380.1 / 337.8 / 557.9 / 558.6 | 88.0 (50 / 0) | 2,584.6 / 2,584.4 / 2,595.7 / 2,597.8 | 15.4 | 0% |
| 100 | 637.1 / 640.4 / 648.6 / 648.9 | 152.5 (100 / 0) | 2,496.5 / 2,497.8 / 2,507.9 / 2,509.4 | 15.9 | 0% |
| 250 | 915.1 / 919.1 / 927.3 / 991.8 | 147.5 (150 / 0) | 3,334.8 / 3,335.9 / 3,340.6 / 3,342.9 | 12.0 | 0% |
| 500 | 685.2 / 592.5 / 1,046.4 / 1,064.3 | 139.1 (150 / 0) | 2,446.3 / 2,446.0 / 2,458.0 / 2,459.0 | 16.3 | 0% |
| 1,000 | 734.4 / 713.5 / 928.9 / 941.3 | 157.1 (150 / 0) | 2,397.7 / 2,385.5 / 2,463.7 / 2,467.4 | 16.2 | 0% |

### 3. AI Planner Deterministic Fallback (`buildDeterministicFallbackPlan`)

*Live Gemini API calls were intentionally excluded to respect quotas.*

| Sim. Users | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RPS | Error % |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 2.109 | 0.550 | 11.687 | 11.687 | 471.7 | 0% |
| 50 | 0.066 | 0.045 | 0.165 | 0.439 | 14,743.0 | 0% |
| 100 | 0.046 | 0.039 | 0.068 | 0.126 | 21,211.5 | 0% |
| 250 | 0.069 | 0.043 | 0.155 | 0.455 | 14,089.7 | 0% |
| 500 | 0.064 | 0.040 | 0.112 | 0.174 | 15,356.7 | 0% |
| 1,000 | 0.043 | 0.029 | 0.067 | 0.153 | 22,640.5 | 0% |

### 4–5. Rate Limiter & Simulated Database (`withFirestoreTimeout`, 5% Stall Injection)

*Database error % equals the intentionally injected 5% stall rate (450ms stall caught cleanly by the 250ms timeout guard).*

| Sim. Users | Rate Limiter P95 / P99 (ms) | RL RPS | RL Buckets | Sim. DB Avg / P50 / P95 / P99 (ms) | DB RPS | DB Timeout Error % |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 0.027 / 0.084 | 584.5 | 100 | 32.2 / 28.2 / 44.5 / 44.5 | 220.5 | 0% *(0 stalls)* |
| 50 | 0.002 / 0.006 | 425,268.9 | 500 | 43.3 / 34.3 / 54.7 / 250.7 | 199.3 | 4.0% *(injected)* |
| 100 | 0.002 / 0.012 | 386,250.5 | 1,000 | 45.9 / 34.8 / 54.6 / 250.2 | 398.9 | 5.0% *(injected)* |
| 250 | 0.002 / 0.005 | 123,504.4 | 2,500 | 45.8 / 35.8 / 55.8 / 250.7 | 995.1 | 4.8% *(injected)* |
| 500 | 0.002 / 0.002 | 724,400.4 | 5,000 | 46.3 / 34.7 / 55.9 / 250.4 | 1,982.6 | 5.0% *(injected)* |
| 1,000 | 0.002 / 0.002 | 678,227.9 | 10,000 | 46.4 / 34.9 / 56.9 / 250.8 | 3,973.8 | 5.0% *(injected)* |

### 6–8. Workflow Queue Simulation (16 Workers, 20% Duplicate Triggers) & Concurrent Google API Ops (Real `sendGmailMessageWithSafeRetry`, 10% Injected 503)

| Sim. Users | Queue Wait Avg / P50 / P95 / P99 (ms) | Queue RPS | Dups Blocked | Google API Sim. Ops | GAPI Avg / P50 / P95 / P99 (ms) | GAPI Retries Recovered | GAPI Error % |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 37.9 / 37.7 / 40.1 / 40.1 | 248.8 | 1 | 10 | 10.4 / 6.9 / 35.8 / 35.8 | 1 | 0% |
| 50 | 21.4 / 20.1 / 34.9 / 40.4 | 1,234.9 | 5 | 50 | 11.0 / 7.3 / 40.9 / 43.2 | 5 | 0% |
| 100 | 36.8 / 37.3 / 64.6 / 68.3 | 1,418.6 | 10 | 100 | 10.6 / 8.4 / 37.5 / 43.5 | 10 | 0% |
| 250 | 84.6 / 84.3 / 156.3 / 162.8 | 1,494.4 | 25 | 120 *(cap)* | 11.3 / 8.9 / 39.5 / 43.8 | 12 | 0% |
| 500 | 164.0 / 163.3 / 305.9 / 319.4 | 1,542.7 | 50 | 120 *(cap)* | 11.2 / 8.6 / 38.9 / 44.2 | 12 | 0% |
| 1,000 | 322.5 / 321.3 / 608.2 / 633.7 | 1,559.0 | 100 | 120 *(cap)* | 11.1 / 8.1 / 40.1 / 43.6 | 12 | 0% |

### 9–12. Summary Across All 12 Evaluation Areas

1. **Login & Authentication:** In-process HMAC session creation/verification scaled to **30,146 RPS (`p95 0.053ms`)** at 1,000 simulated users. Caveat: `POST /api/auth/session` retains a `25 req/min/IP` limit for brute-force safety, so shared NAT offices/schools (>25 logins/min from one IP) will see `429`.
2. **Dashboard Loading Speed:** Local `next dev` `/` SSR returned **0% errors** at 40 concurrent requests (`p95 ~2.46–3.34s`, `12–16 RPS`; cold compile `8.06s`). Production build + CDN edge caching are required for sub-300ms SSR.
3. **AI Chat Response Time:** Deterministic fallback planner averaged `0.043–0.069ms` (`p95 0.067–0.165ms`). Live Gemini API latency/quotas were **not** load-tested.
4. **Backend API Response Times:** `/api/health?probe=live` handled **150 concurrent requests at 139–157 RPS with 0% errors and 0% 429s** after fix.
5. **Database Read/Write Performance:** `withFirestoreTimeout` reliably bounded simulated 450ms stalls to `250.2–250.8ms` (exact injected 5% stall rate). Live Firestore throughput/quotas were **not** load-tested.
6. **Workflow Execution Queue:** 16-worker synthetic pool achieved ~1,559 claims/sec with linear wait-time growth (`p95 608ms` at 1,000 queued items) and blocked 100% of duplicate triggers (`100/100` at `c=1000`). Production `claimAndProcessQueue` now claims up to 4 candidates concurrently without exceeding `maxJobs`.
7. **Background Job Processing:** Production `vercel.json` runs the cron trigger only once daily (`0 6 * * *`) and caps scans globally (`collectionGroup('executionQueue').limit(30)`, `workflows.limit(50)`). This is the **primary real-world throughput ceiling** for background workflows.
8. **Concurrent Google API Operations:** Real `sendGmailMessageWithSafeRetry` recovered 100% of injected 10% transient `503`s (`p95 35.8–40.9ms`, **0 errors, 0 duplicates**). Live Gmail/Drive/Sheets/Calendar quotas were **not** load-tested.
9. **Rate Limiting:** Fixed premature eviction and O(N) thrash. Saturation test (`12,500` unique keys) kept all 12,500 keys in `14.8ms` (`p95 0.001ms`). Still **in-memory per process** — not shared across serverless instances.
10. **Memory & CPU Utilisation:** Harness stayed flat at **250–270 MB RSS / 44–59 MB heap** across `c=10→1000` (`el_p95 10.85–11.67ms`). Local `next-server` runs comfortably inside the 4 GB container after `restart_dev_server` + `webpackMemoryOptimizations: true`.
11. **Error Rates:** **0%** unexpected errors across auth, rate limiter, audit buffer, planner fallback, queue, Google retry helper, liveness probe, and dashboard SSR. Only intentionally injected 5% DB stalls failed (cleanly caught by timeout guard).
12. **System Recovery:** After a 10/10 simulated Gmail `503` outage, recovery achieved **0/10 errors, 0 duplicates, and `0.23ms` recovery time** once upstream returned `200`.

---

## 5. Actual Tested Capacity Summary

- **In-Process Core Code Paths (Simulated Users):** Verified stable up to **1,000 concurrent simulated users** (`0%` unexpected errors, flat memory ~270 MB RSS, event-loop `p95 ~11.1ms`, 100% rate-limit bucket retention at 12,500 keys, 500-user capped audit buffer).
- **Local Single-Process HTTP (`next dev`):** Verified stable at **150 concurrent liveness probes** (`0%` 429/5xx) and **40 concurrent SSR `/` requests** (`0%` errors, `~16 RPS`, `p95 ~2.46s`).
- **End-to-End Real User Capacity (NOT Proven Here):** **Unknown / unverified beyond small staging smoke tests** because live Firebase Auth, Firestore quotas/indexes, Google OAuth/API rate limits, Gemini API RPM/TPM limits, and multi-instance production hosting were not load-tested. Current single-region / once-daily cron / in-memory rate-limit architecture is suited for **early alpha / low tens of active real users**, **not** 250–1,000 simultaneous real users.

---

## 6. Infrastructure Upgrades Required for Higher Real Traffic

| Target Real Concurrent Users | Required Upgrades |
|---|---|
| **~50–100 users** | Deploy production Next.js build (`next start` / Vercel Pro) instead of `next dev`. Replace daily Vercel cron (`0 6 * * *`) with a **1-minute scheduler** (Cloud Scheduler / Vercel Pro Cron / QStash). Add a dedicated staging Firebase project with service-account credentials and run k6/Artillery tests there. |
| **~250 users** | Move `lib/server/rate-limit.ts` to **Redis / Upstash** (atomic sliding window shared across all serverless instances). Replace global `limit(30)` / `limit(50)` queue polling with **Cloud Tasks or Pub/Sub push workers** per job. Add per-user fair-share queue partitioning and review `auth_session` NAT handling (IP + email/device fingerprint). |
| **~500–1,000 users** | Separate **stateless web tier** from **autoscaled background worker pool** (Cloud Run / dedicated queue consumers). Upgrade **Gemini API to Tier 1+ paid quotas** with circuit breaker + token budget queue. Implement **per-user Google API pacing & token-bucket queues** for Gmail/Sheets/Drive/Calendar. Verify Firestore composite indexes, regional co-location (`us-central1` / `asia-southeast1`), and alerting on P95 latency, 429 rate, dead-letter queue depth, and memory RSS. |
