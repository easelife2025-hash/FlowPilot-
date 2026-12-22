import crypto from 'node:crypto';
import {
  applicationDefault,
  cert,
  getApps,
  initializeApp,
  type App,
} from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import firebaseConfig from '@/firebase-applet-config.json';
import type {
  BackendEngineDiagnostics,
  BackendServiceDiagnostic,
} from '@/lib/engine/types';
import { sanitizeErrorMessage } from '@/lib/server/redact';

const FIREBASE_PUBLIC_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SECONDS = 300;

interface CachedCertsState {
  certs: Record<string, string>;
  expiresAtMs: number;
}

declare global {
  var __flowpilotFirebaseCertsCache: CachedCertsState | undefined;
  var __flowpilotFirebaseCertsInflight:
    | Promise<Record<string, string>>
    | undefined;
  var __flowpilotAdminApp: App | undefined;
  var __flowpilotAdminDb: Firestore | undefined;
  var __flowpilotFirestoreQuotaCooldownUntilMs: number | undefined;
  var __flowpilotFirestoreHealthCache:
    | { checkedAtMs: number; service: BackendServiceDiagnostic }
    | undefined;
}

function resolveAdminCredential() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    let parsed: {
      project_id?: string;
      client_email?: string;
      private_key?: string;
    };
    try {
      const jsonText = rawJson.startsWith('{')
        ? rawJson
        : Buffer.from(rawJson, 'base64').toString('utf8');
      parsed = JSON.parse(jsonText) as {
        project_id?: string;
        client_email?: string;
        private_key?: string;
      };
    } catch {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT_JSON is set but could not be parsed as valid JSON.'
      );
    }

    if (!parsed.client_email || !parsed.private_key) {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.'
      );
    }

    return cert({
      projectId: parsed.project_id || firebaseConfig.projectId,
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key.replace(/\\n/g, '\n'),
    });
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim();
  if (clientEmail && privateKey) {
    return cert({
      projectId:
        process.env.FIREBASE_PROJECT_ID?.trim() || firebaseConfig.projectId,
      clientEmail,
      privateKey: privateKey.replace(/\\n/g, '\n'),
    });
  }

  return applicationDefault();
}

function getOrInitAdminApp(): App {
  if (globalThis.__flowpilotAdminApp) {
    return globalThis.__flowpilotAdminApp;
  }

  const existing = getApps();
  if (existing.length > 0) {
    globalThis.__flowpilotAdminApp = existing[0];
    return existing[0];
  }

  const app = initializeApp({
    credential: resolveAdminCredential(),
    projectId: firebaseConfig.projectId,
  });
  globalThis.__flowpilotAdminApp = app;
  return app;
}

export function getAdminFirestore(): Firestore {
  if (globalThis.__flowpilotAdminDb) {
    return globalThis.__flowpilotAdminDb;
  }
  const app = getOrInitAdminApp();
  const dbId = firebaseConfig.firestoreDatabaseId;
  const db =
    dbId && dbId !== '(default)' ? getFirestore(app, dbId) : getFirestore(app);
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Ignore if Firestore settings were already locked earlier in process lifecycle
  }
  globalThis.__flowpilotAdminDb = db;
  return db;
}

export function isAdminFirestorePermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  return (
    code === '7' ||
    /PERMISSION_DENIED/i.test(msg) ||
    /Missing or insufficient permissions/i.test(msg) ||
    /caller does not have permission/i.test(msg)
  );
}

export function isAdminFirestoreCredentialError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    /Could not load the default credentials/i.test(msg) ||
    /Unable to detect a Project Id/i.test(msg) ||
    /ECONNREFUSED|ENOTFOUND|metadata/i.test(msg) ||
    /UNAUTHENTICATED/i.test(msg)
  );
}

export function isAdminFirestoreQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  return (
    code === '8' ||
    code.toLowerCase() === 'resource-exhausted' ||
    /RESOURCE_EXHAUSTED/i.test(msg) ||
    /Quota exceeded/i.test(msg)
  );
}

export class FirestoreTimeoutError extends Error {
  readonly code = 'DEADLINE_EXCEEDED';
  readonly operation: string;
  readonly timeoutMs: number;

  constructor(operation: string, timeoutMs: number) {
    super(`Firestore operation "${operation}" timed out after ${timeoutMs}ms.`);
    this.name = 'FirestoreTimeoutError';
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export function isAdminFirestoreTimeoutError(err: unknown): boolean {
  if (err instanceof FirestoreTimeoutError) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  return (
    code === '4' ||
    code.toUpperCase() === 'DEADLINE_EXCEEDED' ||
    /DEADLINE_EXCEEDED|timed out after \d+ms/i.test(msg)
  );
}

/**
 * Bounds any promise (e.g. Firestore Admin gRPC calls that have no built-in
 * AbortSignal timeout) so stalled database calls fail fast instead of hanging
 * serverless requests until platform kill time.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  createError?: () => Error
): Promise<T> {
  const safeMs = Math.max(50, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            createError
              ? createError()
              : new Error(`Operation "${label}" timed out after ${safeMs}ms.`)
          );
        }, safeMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function withFirestoreTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string
): Promise<T> {
  return withTimeout(
    promise,
    timeoutMs,
    operation,
    () => new FirestoreTimeoutError(operation, Math.max(50, timeoutMs))
  );
}

export function getAdminFirestoreQuotaCooldownRemainingMs(): number {
  const until = globalThis.__flowpilotFirestoreQuotaCooldownUntilMs ?? 0;
  return Math.max(0, until - Date.now());
}

export function isAdminFirestoreQuotaCooldownActive(): boolean {
  return getAdminFirestoreQuotaCooldownRemainingMs() > 0;
}

export function markAdminFirestoreQuotaExceeded(cooldownMs = 120_000): void {
  const until = Date.now() + Math.max(15_000, cooldownMs);
  const current = globalThis.__flowpilotFirestoreQuotaCooldownUntilMs ?? 0;
  if (until > current) {
    globalThis.__flowpilotFirestoreQuotaCooldownUntilMs = until;
  }
  globalThis.__flowpilotFirestoreHealthCache = undefined;
}

export function buildFirestoreQuotaRemediation(): string {
  const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
  return `Free-tier daily Firestore quota resets at midnight Pacific. Review Spark/Enterprise limits at https://firebase.google.com/pricing#cloud-firestore or upgrade in Firebase Console: https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${encodeURIComponent(dbId)}/data?openUpgradeDialog=true`;
}

export async function checkBackendEngineHealth(): Promise<BackendEngineDiagnostics> {
  const services: BackendServiceDiagnostic[] = [];
  const now = Date.now();

  // 1. Admin Firestore database connectivity & IAM check (cached 60s to avoid burning read quota)
  const cachedHealth = globalThis.__flowpilotFirestoreHealthCache;
  if (isAdminFirestoreQuotaCooldownActive()) {
    services.push({
      id: 'firestore_admin',
      name: 'Persistent Execution Database (Firestore Admin)',
      status: 'missing',
      summary: `Firestore daily quota exceeded (${firebaseConfig.projectId}/${firebaseConfig.firestoreDatabaseId || '(default)'}). Pausing Admin Firestore probes briefly to recover.`,
      remediation: buildFirestoreQuotaRemediation(),
    });
  } else if (cachedHealth && now - cachedHealth.checkedAtMs < 60_000) {
    services.push(cachedHealth.service);
  } else {
    try {
      const db = getAdminFirestore();
      await withFirestoreTimeout(
        db.collection('test').doc('connection').get(),
        5_000,
        'health_probe'
      );
      const okService: BackendServiceDiagnostic = {
        id: 'firestore_admin',
        name: 'Persistent Execution Database (Firestore Admin)',
        status: 'configured',
        summary: `Connected to Firestore (${firebaseConfig.projectId}/${firebaseConfig.firestoreDatabaseId || '(default)'}).`,
      };
      globalThis.__flowpilotFirestoreHealthCache = {
        checkedAtMs: now,
        service: okService,
      };
      services.push(okService);
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) {
        markAdminFirestoreQuotaExceeded();
        services.push({
          id: 'firestore_admin',
          name: 'Persistent Execution Database (Firestore Admin)',
          status: 'missing',
          summary: `Firestore daily quota exceeded (${firebaseConfig.projectId}/${firebaseConfig.firestoreDatabaseId || '(default)'}).`,
          remediation: buildFirestoreQuotaRemediation(),
        });
      } else if (isAdminFirestorePermissionError(err)) {
        services.push({
          id: 'firestore_admin',
          name: 'Persistent Execution Database (Firestore Admin)',
          status: 'permission_denied',
          summary: `Server runtime lacks IAM permission to access Firestore on project "${firebaseConfig.projectId}".`,
          remediation: `Grant Cloud Datastore User (roles/datastore.user) to your server runtime service account in Google Cloud IAM for project "${firebaseConfig.projectId}".`,
        });
      } else {
        services.push({
          id: 'firestore_admin',
          name: 'Persistent Execution Database (Firestore Admin)',
          status: 'missing',
          summary:
            err instanceof Error
              ? `Firestore Admin SDK is not configured: ${sanitizeErrorMessage(err, 'Configuration missing.')}`
              : 'Firestore Admin SDK credentials are missing.',
          remediation:
            'On Vercel or external hosts, add FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) for a service account with roles/datastore.user to your server Environment Variables, then redeploy.',
        });
      }
    }
  }

  // 2. Google OAuth credentials check
  const hasOAuth =
    Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID?.trim()) &&
    Boolean(process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim());
  services.push({
    id: 'oauth_client',
    name: 'Google Workspace OAuth Client',
    status: hasOAuth ? 'configured' : 'missing',
    summary: hasOAuth
      ? 'Google OAuth client ID and secret are configured on the server.'
      : 'GOOGLE_OAUTH_CLIENT_ID or GOOGLE_OAUTH_CLIENT_SECRET is missing.',
    remediation: hasOAuth
      ? undefined
      : 'Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in server Secrets so the engine can refresh Google tokens offline.',
  });

  // 3. Persistent OAuth encryption key check
  const encKey =
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim();
  const hasEncKey = Boolean(encKey && encKey.length >= 16);
  services.push({
    id: 'encryption_key',
    name: 'Persistent Token Encryption Key',
    status: hasEncKey ? 'configured' : 'missing',
    summary: hasEncKey
      ? 'Persistent AES-256-GCM encryption secret is configured for OAuth tokens across restarts.'
      : 'OAUTH_TOKEN_ENCRYPTION_KEY / SESSION_SECRET is missing (server falls back to ephemeral in-memory key).',
    remediation: hasEncKey
      ? undefined
      : 'Set a 32+ character OAUTH_TOKEN_ENCRYPTION_KEY (or SESSION_SECRET) in server Secrets so stored Google refresh tokens survive server restarts.',
  });

  // 4. Autonomous worker secret check
  const hasWorkerSecret = Boolean(
    process.env.FLOWPILOT_WORKER_SECRET?.trim() ||
      process.env.CRON_SECRET?.trim()
  );
  services.push({
    id: 'worker_auth',
    name: 'Autonomous Scheduler / Worker Auth',
    status: hasWorkerSecret ? 'configured' : 'missing',
    summary: hasWorkerSecret
      ? 'FLOWPILOT_WORKER_SECRET is configured for headless cron triggers and queue workers.'
      : 'FLOWPILOT_WORKER_SECRET is not set yet (background cron callers cannot authenticate headless worker runs).',
    remediation: hasWorkerSecret
      ? undefined
      : 'Set FLOWPILOT_WORKER_SECRET in server Secrets and configure Cloud Scheduler or Cron to call POST /api/engine/triggers with Authorization: Bearer <FLOWPILOT_WORKER_SECRET>.',
  });

  const firestoreOk = services[0]?.status === 'configured';
  return {
    checkedAtMs: Date.now(),
    interactiveExecutionReady: firestoreOk && hasOAuth,
    autonomousWorkerReady:
      firestoreOk && hasOAuth && hasEncKey && hasWorkerSecret,
    services,
  };
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 300;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return 300;
  const seconds = Number.parseInt(match[1], 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 300;
}

async function fetchGooglePublicCerts(
  forceRefresh = false
): Promise<Record<string, string>> {
  const cached = globalThis.__flowpilotFirebaseCertsCache;
  if (!forceRefresh && cached && cached.expiresAtMs > Date.now()) {
    return cached.certs;
  }

  if (!forceRefresh && globalThis.__flowpilotFirebaseCertsInflight) {
    return globalThis.__flowpilotFirebaseCertsInflight;
  }

  const promise = (async () => {
    const res = await fetch(FIREBASE_PUBLIC_CERTS_URL, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(
        `Failed to load Google Firebase signing certificates (HTTP ${res.status}).`
      );
    }

    const certs = (await res.json()) as Record<string, string>;
    if (!certs || typeof certs !== 'object' || Object.keys(certs).length === 0) {
      throw new Error('Google Firebase signing certificate response was empty.');
    }

    const maxAgeSec = parseMaxAgeSeconds(res.headers.get('cache-control'));
    globalThis.__flowpilotFirebaseCertsCache = {
      certs,
      expiresAtMs: Date.now() + maxAgeSec * 1000,
    };
    return certs;
  })();

  globalThis.__flowpilotFirebaseCertsInflight = promise;
  try {
    return await promise;
  } finally {
    if (globalThis.__flowpilotFirebaseCertsInflight === promise) {
      globalThis.__flowpilotFirebaseCertsInflight = undefined;
    }
  }
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface FirebaseJwtPayload {
  aud?: unknown;
  iss?: unknown;
  sub?: unknown;
  exp?: unknown;
  iat?: unknown;
  auth_time?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  firebase?: {
    sign_in_provider?: unknown;
  };
}

function decodeBase64UrlJson<T>(segment: string): T {
  const decoded = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(decoded) as T;
}

export interface VerifiedFirebaseToken {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  signInProvider: string;
}

export async function verifyFirebaseIdToken(
  idToken: string
): Promise<VerifiedFirebaseToken> {
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('Malformed Firebase ID token.');
  }

  const [headerSegment, payloadSegment, signatureSegment] = parts;
  const header = decodeBase64UrlJson<JwtHeader>(headerSegment);
  const payload = decodeBase64UrlJson<FirebaseJwtPayload>(payloadSegment);

  if (header.alg !== 'RS256') {
    throw new Error('Unsupported Firebase ID token signing algorithm.');
  }
  if (typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Missing key ID in Firebase ID token header.');
  }

  let certs = await fetchGooglePublicCerts(false);
  let publicCertPem = certs[header.kid];
  if (!publicCertPem) {
    certs = await fetchGooglePublicCerts(true);
    publicCertPem = certs[header.kid];
  }
  if (!publicCertPem || typeof publicCertPem !== 'string') {
    throw new Error('Unknown Firebase ID token signing key ID.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerSegment}.${payloadSegment}`);
  verifier.end();

  const signatureBuffer = Buffer.from(signatureSegment, 'base64url');
  const signatureValid = verifier.verify(publicCertPem, signatureBuffer);
  if (!signatureValid) {
    throw new Error('Invalid Firebase ID token signature.');
  }

  const projectId = firebaseConfig.projectId;
  const nowSec = Math.floor(Date.now() / 1000);

  if (payload.aud !== projectId) {
    throw new Error('Firebase ID token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Firebase ID token issuer mismatch.');
  }
  if (
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    payload.sub.length > 128
  ) {
    throw new Error('Firebase ID token subject (uid) is invalid.');
  }
  if (
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    throw new Error('Firebase ID token has expired.');
  }
  if (
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    payload.iat > nowSec + CLOCK_SKEW_SECONDS
  ) {
    throw new Error('Firebase ID token issued-at timestamp is invalid.');
  }
  if (
    payload.auth_time !== undefined &&
    (typeof payload.auth_time !== 'number' ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSec + CLOCK_SKEW_SECONDS)
  ) {
    throw new Error('Firebase ID token auth_time timestamp is invalid.');
  }

  const email = typeof payload.email === 'string' ? payload.email : '';
  const displayName =
    typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim()
      : email
      ? email.split('@')[0]
      : 'FlowPilot User';
  const signInProvider =
    typeof payload.firebase?.sign_in_provider === 'string'
      ? payload.firebase.sign_in_provider
      : 'password';

  return {
    uid: payload.sub,
    email,
    emailVerified: Boolean(payload.email_verified),
    displayName,
    signInProvider,
  };
}

