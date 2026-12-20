# FlowPilot Production Deployment Guide

This guide covers the final manual setup steps needed to move FlowPilot from a hardened codebase to a live multi-user production deployment.

## 1. Required Production Secrets

Generate three distinct 32+ byte random secrets:

```bash
openssl rand -base64 32   # -> SESSION_SECRET
openssl rand -base64 32   # -> OAUTH_TOKEN_ENCRYPTION_KEY
openssl rand -base64 32   # -> FLOWPILOT_WORKER_SECRET
```

Store all variables in your hosting provider's encrypted secret manager (Vercel Environment Variables or Cloud Run Secret Manager). Never commit secrets to git.

| Variable | Required | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | Yes | Server-side Gemini AI calls |
| `APP_URL` | Yes | HTTPS origin used for OAuth callbacks |
| `SESSION_SECRET` | Yes | Signs `HttpOnly` session cookies (`>= 32` chars) |
| `OAUTH_TOKEN_ENCRYPTION_KEY` | Yes | AES-256-GCM vault key (distinct from `SESSION_SECRET`) |
| `FLOWPILOT_WORKER_SECRET` | Yes | Authenticates headless cron calls to `/api/engine/triggers` & `/api/engine/worker` |
| `GOOGLE_OAUTH_CLIENT_ID` | Yes | Google OAuth 2.0 Web Client ID |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Yes | Google OAuth 2.0 Web Client Secret |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Yes (off-GCP) | Service account JSON granted **only** `roles/datastore.user` |
| `GMAIL_PUBSUB_TOPIC` | Optional | Real-time Gmail push topic (falls back to polling when omitted) |
| `GMAIL_PUBSUB_VERIFICATION_TOKEN` | Optional | Shared secret validating Pub/Sub webhook deliveries |
| `ERROR_MONITOR_WEBHOOK_URL` | Optional | HTTPS webhook for sanitized server/client error alerts |

Verify your environment before deploying:

```bash
npm run preflight
```

## 2. Firebase Console (`flowpilot-7f0de`)

1. **Authentication → Settings → Authorized domains**: add your production domain.
2. **Authentication → Sign-in method**: confirm Google (and Email/Password if used) are enabled.
3. **Firestore Database → Rules**: review and publish the latest `firestore.rules` from this repository.
4. **GCP Console → APIs & Services → Credentials**: restrict the public Firebase Web API key to your production HTTP referrers.

## 3. Google Cloud APIs & OAuth Consent Screen

1. Enable **Gmail API**, **Google Drive API**, **Google Sheets API**, and **Google Calendar API** in your OAuth project.
2. Add Authorized Redirect URI:
   `https://<your-production-domain>/api/integrations/google/callback`
3. Configure the OAuth consent screen using:
   - Privacy Policy: `https://<your-production-domain>/privacy`
   - Terms of Service: `https://<your-production-domain>/terms`
4. Submit **OAuth verification** before opening to general users. While in *Testing* mode, refresh tokens expire every **7 days**. Restricted scopes (`gmail.readonly`, broad `drive`) may require Google's restricted-scope security assessment.

## 4. Build, Probes & Error Monitoring

- Run in CI / Vercel / Docker build:
  ```bash
  NODE_ENV=production npm run build
  ```
- **Liveness probe** (always `200` when the server is alive):
  `GET https://<your-production-domain>/api/health?probe=live`
- **Readiness probe** (`200` when required env vars are configured, `503` if degraded; exposes booleans only, never secrets):
  `GET https://<your-production-domain>/api/health`
- Server and client error boundaries emit structured JSON logs to stdout/stderr (captured by Vercel Logs / Cloud Logging) and optionally POST sanitized alerts to `ERROR_MONITOR_WEBHOOK_URL`.

## 5. Headless Background Scheduler

`vercel.json` runs `/api/engine/triggers` once daily (`0 6 * * *`). For hourly, minute-interval, or exact local-time workflows, configure Cloud Scheduler or an external cron to run every **1–5 minutes**:

```http
POST https://<your-production-domain>/api/engine/triggers
Authorization: Bearer <FLOWPILOT_WORKER_SECRET>
```

## 6. Services Requiring Billing (Optional / Before Enabling)

Do not enable until you approve the cost:

- **Firebase Blaze Plan**: required for automated Firestore backups, Point-in-Time Recovery (PITR), or usage above Spark free tier (50k reads / 40k writes daily).
- **Cloud Scheduler**: billing account required (free tier includes 3 jobs/month).
- **Cloud Pub/Sub**: optional for instant Gmail push webhooks (polling fallback works without it).
- **Upstash Redis / Distributed Rate Limiter**: optional if running more than 1 concurrent server instance (default rate limiter is in-memory per instance).
- **Vercel Pro / Cloud Run**: needed if you require higher cron frequency, longer timeouts, or dedicated SLAs.
- **CASA Tier 2+ Verification**: may apply if publishing broad restricted Gmail/Drive scopes publicly.
