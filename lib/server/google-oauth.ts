import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import {
  GOOGLE_IDENTITY_SCOPES,
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  resolveMinimumScopesForService,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  deleteStoredIntegrationRecord,
  getStoredIntegrationRecord,
  listStoredIntegrationRecords,
  toPublicIntegrationStatus,
  upsertStoredIntegrationRecord,
  type StoredGoogleOAuthRecord,
} from './oauth-vault';
import { getAdminFirestore, withTimeout } from './firebase-admin';
import { safeLogWarn } from './redact';
import { recordSecurityAuditLog } from './security-audit';

export const OAUTH_TX_COOKIE_NAME = 'flowpilot_google_oauth_tx';
export const OAUTH_TX_TTL_SECONDS = 60 * 10; // 10 minutes

export interface OAuthTransactionPayload {
  state: string;
  codeVerifier: string;
  uid: string;
  serviceId: GoogleServiceId;
  selectedAutomationIds: string[];
  scopes: string[];
  redirectUri: string;
  exp: number;
}

declare global {
  var __flowpilotOAuthTxStore: Map<string, OAuthTransactionPayload> | undefined;
  var __flowpilotOAuthConsumedStates: Map<string, number> | undefined;
  var __flowpilotOAuthRefreshInFlight:
    | Map<string, Promise<StoredGoogleOAuthRecord>>
    | undefined;
}

function getOAuthRefreshInFlightStore(): Map<
  string,
  Promise<StoredGoogleOAuthRecord>
> {
  if (!globalThis.__flowpilotOAuthRefreshInFlight) {
    globalThis.__flowpilotOAuthRefreshInFlight = new Map();
  }
  return globalThis.__flowpilotOAuthRefreshInFlight;
}

function getOAuthTxStore(): Map<string, OAuthTransactionPayload> {
  if (!globalThis.__flowpilotOAuthTxStore) {
    globalThis.__flowpilotOAuthTxStore = new Map();
  }
  return globalThis.__flowpilotOAuthTxStore;
}

function getConsumedOAuthStatesStore(): Map<string, number> {
  if (!globalThis.__flowpilotOAuthConsumedStates) {
    globalThis.__flowpilotOAuthConsumedStates = new Map();
  }
  return globalThis.__flowpilotOAuthConsumedStates;
}

function pruneExpiredTransactions(): void {
  const store = getOAuthTxStore();
  const consumed = getConsumedOAuthStatesStore();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [key, tx] of store.entries()) {
    if (tx.exp <= nowSec) {
      store.delete(key);
    }
  }
  for (const [stateHash, expSec] of consumed.entries()) {
    if (expSec <= nowSec) {
      consumed.delete(stateHash);
    }
  }
}

function hashOAuthState(state: string): string {
  return crypto.createHash('sha256').update(state, 'utf8').digest('hex');
}

export function isOAuthStateAlreadyConsumed(state: string | null): boolean {
  if (!state) return false;
  pruneExpiredTransactions();
  return getConsumedOAuthStatesStore().has(hashOAuthState(state));
}

export function markOAuthStateConsumed(state: string, expSec: number): void {
  pruneExpiredTransactions();
  getConsumedOAuthStatesStore().set(hashOAuthState(state), expSec);
}

export function saveOAuthTransaction(tx: OAuthTransactionPayload): void {
  pruneExpiredTransactions();
  getOAuthTxStore().set(tx.state, tx);
}

export function consumeOAuthTransaction(
  state: string | null
): OAuthTransactionPayload | null {
  if (!state) return null;
  pruneExpiredTransactions();
  const consumed = getConsumedOAuthStatesStore();
  const stateHash = hashOAuthState(state);
  if (consumed.has(stateHash)) {
    return null;
  }
  const store = getOAuthTxStore();
  const tx = store.get(state) ?? null;
  if (tx) {
    store.delete(state);
    consumed.set(stateHash, tx.exp);
  }
  return tx;
}

interface GoogleClientCredentials {
  clientId: string;
  clientSecret: string;
}

function getGoogleClientCredentials(): GoogleClientCredentials | null {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return null;
  }
  return { clientId, clientSecret };
}

export function isGoogleOAuthConfigured(): boolean {
  return getGoogleClientCredentials() !== null;
}

export function resolveAppBaseUrl(req?: NextRequest): string {
  const envAppUrl = process.env.APP_URL?.trim();
  if (
    envAppUrl &&
    envAppUrl !== 'MY_APP_URL' &&
    /^https?:\/\//i.test(envAppUrl)
  ) {
    return envAppUrl.replace(/\/+$/, '');
  }

  if (req) {
    const rawProto = req.headers
      .get('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const forwardedProto =
      rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
    const rawHost =
      req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
      req.headers.get('host')?.split(',')[0]?.trim();
    if (rawHost && /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
      return `${forwardedProto}://${rawHost}`.replace(/\/+$/, '');
    }
    return req.nextUrl.origin.replace(/\/+$/, '');
  }

  return '';
}

export function resolveGoogleCallbackUrl(req?: NextRequest): string {
  const base = resolveAppBaseUrl(req);
  if (!base) return '/api/integrations/google/callback';
  return `${base}/api/integrations/google/callback`;
}

export function createGoogleAuthorizationRequest(params: {
  uid: string;
  serviceId: GoogleServiceId;
  selectedAutomationIds?: string[];
  redirectUri: string;
}): {
  authUrl: string;
  transaction: OAuthTransactionPayload;
} {
  const creds = getGoogleClientCredentials();
  if (!creds) {
    throw new Error(
      'Google OAuth 2.0 is not configured on the server yet. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET to your server Secrets.'
    );
  }

  const { selectedIds, scopes } = resolveMinimumScopesForService(
    params.serviceId,
    params.selectedAutomationIds
  );

  const state = crypto.randomBytes(24).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');

  const requestedScopes = Array.from(
    new Set([...GOOGLE_IDENTITY_SCOPES, ...scopes])
  );

  const query = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: requestedScopes.join(' '),
    access_type: 'offline',
    prompt: 'consent select_account',
    include_granted_scopes: 'true',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${query.toString()}`;
  const nowSec = Math.floor(Date.now() / 1000);

  const transaction: OAuthTransactionPayload = {
    state,
    codeVerifier,
    uid: params.uid,
    serviceId: params.serviceId,
    selectedAutomationIds: selectedIds,
    scopes,
    redirectUri: params.redirectUri,
    exp: nowSec + OAUTH_TX_TTL_SECONDS,
  };

  saveOAuthTransaction(transaction);

  return {
    authUrl,
    transaction,
  };
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

function mapGoogleOAuthTokenError(
  errorCode: string | undefined,
  description: string | undefined,
  serviceName: string
): string {
  switch (errorCode) {
    case 'invalid_grant':
      return `Google authorization expired or was revoked for ${serviceName}. Reconnect your Google account (if your Google Cloud OAuth consent screen is in Testing mode, refresh tokens expire every 7 days—publish it to Production to keep sessions permanent).`;
    case 'redirect_uri_mismatch':
      return 'OAuth redirect URI mismatch. Verify the callback URL is registered in your Google Cloud OAuth client.';
    case 'invalid_client':
      return 'Google OAuth client credentials were rejected. Check GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.';
    case 'access_denied':
      return `Access was declined on Google for ${serviceName}.`;
    default:
      return (
        description ||
        errorCode ||
        `Google authorization failed for ${serviceName}.`
      );
  }
}

export async function exchangeCodeAndStoreConnection(params: {
  uid: string;
  serviceId: GoogleServiceId;
  selectedAutomationIds: string[];
  requestedScopes: string[];
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<PublicGoogleIntegrationStatus> {
  const creds = getGoogleClientCredentials();
  const def = GOOGLE_INTEGRATION_BY_ID[params.serviceId];
  if (!creds) {
    throw new Error('Google OAuth client credentials are not configured.');
  }

  const form = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
    grant_type: 'authorization_code',
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as GoogleTokenResponse;

  if (!tokenRes.ok || !tokenJson.access_token) {
    const message = mapGoogleOAuthTokenError(
      tokenJson.error,
      tokenJson.error_description,
      def.name
    );
    await recordFailedConnectionAttempt(
      params.uid,
      params.serviceId,
      params.selectedAutomationIds,
      message
    );
    throw new Error(message);
  }

  // Verify user identity and email using the issued access token
  const userInfoRes = await fetch(
    'https://www.googleapis.com/oauth2/v3/userinfo',
    {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(12_000),
    }
  );
  const userInfo = (await userInfoRes.json().catch(() => ({}))) as {
    email?: string;
  };
  const accountEmail = userInfo.email?.trim();
  if (!userInfoRes.ok || !accountEmail) {
    const message = `Could not verify your Google account email for ${def.name}.`;
    await recordFailedConnectionAttempt(
      params.uid,
      params.serviceId,
      params.selectedAutomationIds,
      message
    );
    throw new Error(message);
  }

  const grantedScopeList = tokenJson.scope
    ? tokenJson.scope
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => s.startsWith('https://www.googleapis.com/auth/') && s !== 'https://www.googleapis.com/auth/userinfo.email')
    : params.requestedScopes;

  const missingScopes = params.requestedScopes.filter(
    (reqScope) => !grantedScopeList.includes(reqScope)
  );
  if (missingScopes.length > 0) {
    const message = `Required ${def.name} permissions were not granted on the Google consent screen. Please approve the requested permissions to connect.`;
    await recordFailedConnectionAttempt(
      params.uid,
      params.serviceId,
      params.selectedAutomationIds,
      message
    );
    throw new Error(message);
  }

  const now = Date.now();
  const expiresInMs =
    typeof tokenJson.expires_in === 'number' && tokenJson.expires_in > 0
      ? tokenJson.expires_in * 1000
      : 3500 * 1000;

  const existing = await getStoredIntegrationRecord(params.uid, params.serviceId);

  const record: StoredGoogleOAuthRecord = {
    uid: params.uid,
    serviceId: params.serviceId,
    status: 'connected',
    accountEmail,
    selectedAutomationIds: params.selectedAutomationIds,
    grantedScopes:
      grantedScopeList.length > 0 ? grantedScopeList : params.requestedScopes,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token || existing?.refreshToken,
    tokenType: tokenJson.token_type || 'Bearer',
    expiresAt: now + expiresInMs,
    connectedAt: now,
    lastRefreshedAt: existing?.lastRefreshedAt,
    lastCheckedAt: existing?.lastCheckedAt,
    lastCheckStatus: existing?.lastCheckStatus,
    lastError: null,
    updatedAt: now,
  };

  await upsertStoredIntegrationRecord(params.uid, record);
  void recordSecurityAuditLog({
    uid: params.uid,
    category: 'oauth',
    action: 'oauth_connected',
    outcome: 'allowed',
    serviceId: params.serviceId,
    resourceType: 'google_integration',
    resourceId: params.serviceId,
    summary: `Connected ${def.name} (${grantedScopeList.length} granted scopes).`,
  });

  // Immediately run an official API check to confirm the service accepts the token
  return verifyServiceConnection(params.uid, params.serviceId);
}

export async function recordFailedConnectionAttempt(
  uid: string,
  serviceId: GoogleServiceId,
  selectedAutomationIds: string[] | undefined,
  errorMessage: string
): Promise<PublicGoogleIntegrationStatus> {
  const existing = await getStoredIntegrationRecord(uid, serviceId);
  const now = Date.now();

  const updated: StoredGoogleOAuthRecord = {
    uid,
    serviceId,
    status:
      existing?.status === 'connected' && existing?.refreshToken
        ? 'connected'
        : 'failed',
    accountEmail: existing?.accountEmail,
    selectedAutomationIds:
      selectedAutomationIds && selectedAutomationIds.length > 0
        ? selectedAutomationIds
        : existing?.selectedAutomationIds ?? [],
    grantedScopes: existing?.grantedScopes ?? [],
    accessToken: existing?.accessToken,
    refreshToken: existing?.refreshToken,
    expiresAt: existing?.expiresAt,
    connectedAt: existing?.connectedAt,
    lastRefreshedAt: existing?.lastRefreshedAt,
    lastCheckedAt: existing?.lastCheckedAt,
    lastCheckStatus: 'failed',
    lastError: errorMessage.slice(0, 400),
    updatedAt: now,
  };

  await upsertStoredIntegrationRecord(uid, updated);
  void recordSecurityAuditLog({
    uid,
    category: 'oauth',
    action: 'oauth_connection_failed',
    outcome: 'failed',
    serviceId,
    resourceType: 'google_integration',
    resourceId: serviceId,
    summary: errorMessage,
  });
  return toPublicIntegrationStatus(serviceId, updated);
}

async function performGoogleAccessTokenRefresh(
  uid: string,
  serviceId: GoogleServiceId
): Promise<StoredGoogleOAuthRecord> {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  const creds = getGoogleClientCredentials();
  const record = await getStoredIntegrationRecord(uid, serviceId);

  if (!record || !record.refreshToken) {
    if (record) {
      await upsertStoredIntegrationRecord(uid, {
        ...record,
        status: 'expired',
        accessToken: undefined,
        lastCheckStatus: 'failed',
        lastError: `Your ${def.name} access token expired and no refresh token is stored. Please reconnect your Google account.`,
        updatedAt: Date.now(),
      });
    }
    throw new Error(
      `Your ${def.name} session expired. Please reconnect your Google account.`
    );
  }

  if (!creds) {
    throw new Error(
      'Google OAuth credentials are missing on the server, so the token cannot be refreshed.'
    );
  }

  const form = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: record.refreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  });

  const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse;
  if (!res.ok || !data.access_token) {
    const isRevoked = data.error === 'invalid_grant';
    const message = mapGoogleOAuthTokenError(
      data.error,
      data.error_description,
      def.name
    );

    const failedRecord: StoredGoogleOAuthRecord = {
      ...record,
      status: isRevoked ? 'revoked' : 'failed',
      accessToken: undefined,
      refreshToken: isRevoked ? undefined : record.refreshToken,
      lastCheckStatus: 'failed',
      lastError: message,
      updatedAt: Date.now(),
    };
    await upsertStoredIntegrationRecord(uid, failedRecord);
    void recordSecurityAuditLog({
      uid,
      category: 'oauth',
      action: isRevoked ? 'oauth_refresh_revoked' : 'oauth_refresh_failed',
      outcome: 'failed',
      serviceId,
      resourceType: 'google_integration',
      resourceId: serviceId,
      summary: message,
    });
    throw new Error(message);
  }

  const now = Date.now();
  const expiresInMs =
    typeof data.expires_in === 'number' && data.expires_in > 0
      ? data.expires_in * 1000
      : 3500 * 1000;

  const refreshedRecord: StoredGoogleOAuthRecord = {
    ...record,
    status: 'connected',
    accessToken: data.access_token,
    refreshToken: data.refresh_token || record.refreshToken,
    expiresAt: now + expiresInMs,
    lastRefreshedAt: now,
    lastError: null,
    updatedAt: now,
  };

  await upsertStoredIntegrationRecord(uid, refreshedRecord);
  return refreshedRecord;
}

export async function refreshGoogleAccessToken(
  uid: string,
  serviceId: GoogleServiceId
): Promise<StoredGoogleOAuthRecord> {
  const inFlightStore = getOAuthRefreshInFlightStore();
  const lockKey = `${uid}:${serviceId}`;
  const existingPromise = inFlightStore.get(lockKey);
  if (existingPromise) {
    return existingPromise;
  }

  const refreshPromise = performGoogleAccessTokenRefresh(uid, serviceId).finally(
    () => {
      if (inFlightStore.get(lockKey) === refreshPromise) {
        inFlightStore.delete(lockKey);
      }
    }
  );
  inFlightStore.set(lockKey, refreshPromise);
  return refreshPromise;
}

/**
 * Loads public Google Workspace connection statuses and silently auto-refreshes
 * any expired or soon-to-expire 1-hour access token that has a stored offline refresh token.
 */
export async function listFreshPublicIntegrationStatuses(
  uid: string,
  options?: { listTimeoutMs?: number; refreshTimeoutMs?: number }
): Promise<Record<GoogleServiceId, PublicGoogleIntegrationStatus>> {
  const listTimeoutMs = options?.listTimeoutMs ?? 6_500;
  const refreshTimeoutMs = options?.refreshTimeoutMs ?? 8_500;

  let records: Partial<Record<GoogleServiceId, StoredGoogleOAuthRecord>> = {};
  try {
    records = await withTimeout(
      listStoredIntegrationRecords(uid),
      listTimeoutMs,
      'oauth_list_records'
    );
  } catch (err) {
    safeLogWarn(
      'google_oauth.list_statuses_failed',
      'Could not load stored Google integration records; returning disconnected statuses.',
      err
    );
    return {
      gmail: toPublicIntegrationStatus('gmail', undefined),
      drive: toPublicIntegrationStatus('drive', undefined),
      sheets: toPublicIntegrationStatus('sheets', undefined),
      calendar: toPublicIntegrationStatus('calendar', undefined),
    };
  }
  const now = Date.now();
  const refreshBufferMs = 120_000; // Refresh proactively within 2 minutes of expiry

  const updatedMap: Partial<Record<GoogleServiceId, StoredGoogleOAuthRecord>> = {
    ...records,
  };

  const refreshTargets = GOOGLE_SERVICE_IDS.filter((serviceId) => {
    const rec = records[serviceId];
    if (!rec || !rec.refreshToken) return false;
    if (rec.status === 'revoked') return false;
    if (rec.status === 'expired') return true;
    return (
      !rec.accessToken ||
      typeof rec.expiresAt !== 'number' ||
      rec.expiresAt - now <= refreshBufferMs
    );
  });

  if (refreshTargets.length > 0) {
    await Promise.allSettled(
      refreshTargets.map(async (serviceId) => {
        try {
          updatedMap[serviceId] = await withTimeout(
            refreshGoogleAccessToken(uid, serviceId),
            refreshTimeoutMs,
            `oauth_refresh_${serviceId}`
          );
        } catch (refreshErr) {
          safeLogWarn(
            'google_oauth.refresh_failed_or_timed_out',
            `Token refresh for ${serviceId} failed or timed out; using cached status.`,
            refreshErr
          );
          try {
            const latest = await withTimeout(
              getStoredIntegrationRecord(uid, serviceId),
              2_000,
              `oauth_reread_${serviceId}`
            );
            if (latest) {
              updatedMap[serviceId] = latest;
            }
          } catch (readErr) {
            safeLogWarn(
              'google_oauth.refresh_fallback_read_failed',
              `Could not re-read stored integration record for ${serviceId} after refresh failure.`,
              readErr
            );
          }
        }
      })
    );
  }

  return {
    gmail: toPublicIntegrationStatus('gmail', updatedMap.gmail),
    drive: toPublicIntegrationStatus('drive', updatedMap.drive),
    sheets: toPublicIntegrationStatus('sheets', updatedMap.sheets),
    calendar: toPublicIntegrationStatus('calendar', updatedMap.calendar),
  };
}

async function pingGoogleServiceEndpoint(
  serviceId: GoogleServiceId,
  accessToken: string,
  grantedScopes: string[]
): Promise<{ ok: boolean; httpStatus: number; error?: string }> {
  let endpoint = 'https://www.googleapis.com/oauth2/v3/userinfo';

  if (serviceId === 'gmail') {
    endpoint = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
  } else if (serviceId === 'drive') {
    endpoint =
      'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)';
  } else if (serviceId === 'sheets') {
    if (
      grantedScopes.includes(
        'https://www.googleapis.com/auth/drive.metadata.readonly'
      )
    ) {
      endpoint =
        "https://www.googleapis.com/drive/v3/files?q=mimeType%3D'application%2Fvnd.google-apps.spreadsheet'&pageSize=1&fields=files(id)";
    } else {
      const tokenInfoRes = await fetch('https://oauth2.googleapis.com/tokeninfo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: accessToken }).toString(),
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
      });
      if (!tokenInfoRes.ok) {
        return {
          ok: false,
          httpStatus: tokenInfoRes.status,
          error: 'Google Sheets token verification failed.',
        };
      }
      const info = (await tokenInfoRes.json().catch(() => ({}))) as {
        scope?: string;
      };
      const scopes = (info.scope || '').split(/\s+/);
      const hasSheetsScope =
        scopes.includes('https://www.googleapis.com/auth/spreadsheets') ||
        scopes.includes('https://www.googleapis.com/auth/spreadsheets.readonly');
      return hasSheetsScope
        ? { ok: true, httpStatus: 200 }
        : {
            ok: false,
            httpStatus: 403,
            error: 'Google Sheets permission is no longer active on this token.',
          };
    }
  } else if (serviceId === 'calendar') {
    endpoint =
      'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1';
  }

  const res = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });

  if (res.ok) {
    return { ok: true, httpStatus: res.status };
  }

  const payload = (await res.json().catch(() => ({}))) as {
    error?: { message?: string };
  };
  return {
    ok: false,
    httpStatus: res.status,
    error:
      payload.error?.message ||
      `Google API check returned status ${res.status}.`,
  };
}

export async function verifyServiceConnection(
  uid: string,
  serviceId: GoogleServiceId
): Promise<PublicGoogleIntegrationStatus> {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  let record = await getStoredIntegrationRecord(uid, serviceId);

  if (!record || (!record.accessToken && !record.refreshToken)) {
    throw new Error(`${def.name} is not connected yet.`);
  }

  const now = Date.now();
  const isNearExpiry =
    !record.accessToken ||
    typeof record.expiresAt !== 'number' ||
    record.expiresAt - now <= 60_000;

  let refreshedNow = false;
  if (isNearExpiry) {
    record = await refreshGoogleAccessToken(uid, serviceId);
    refreshedNow = true;
  }

  let check = await pingGoogleServiceEndpoint(
    serviceId,
    record.accessToken!,
    record.grantedScopes
  );

  // If Google returns 401 and we haven't just refreshed, try one refresh + retry
  if (!check.ok && check.httpStatus === 401 && !refreshedNow && record.refreshToken) {
    record = await refreshGoogleAccessToken(uid, serviceId);
    check = await pingGoogleServiceEndpoint(
      serviceId,
      record.accessToken!,
      record.grantedScopes
    );
  }

  const checkTime = Date.now();
  if (check.ok) {
    const healthyRecord: StoredGoogleOAuthRecord = {
      ...record,
      status: 'connected',
      lastCheckedAt: checkTime,
      lastCheckStatus: 'ok',
      lastError: null,
      updatedAt: checkTime,
    };
    await upsertStoredIntegrationRecord(uid, healthyRecord);
    return toPublicIntegrationStatus(serviceId, healthyRecord);
  }

  const failedStatus = check.httpStatus === 401 ? 'revoked' : 'failed';
  const failedRecord: StoredGoogleOAuthRecord = {
    ...record,
    status: failedStatus,
    accessToken: check.httpStatus === 401 ? undefined : record.accessToken,
    refreshToken: check.httpStatus === 401 ? undefined : record.refreshToken,
    lastCheckStatus: 'failed',
    lastError: check.error || `Connection check failed for ${def.name}.`,
    updatedAt: checkTime,
  };
  await upsertStoredIntegrationRecord(uid, failedRecord);
  throw new Error(failedRecord.lastError!);
}

export async function revokeAndDisconnectService(
  uid: string,
  serviceId: GoogleServiceId
): Promise<{ ok: true; revokedWithGoogle: boolean }> {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  const record = await getStoredIntegrationRecord(uid, serviceId);
  let revokedWithGoogle = false;

  // Stop active Gmail push watch before revoking the token so Gmail stops pushing events cleanly.
  if (serviceId === 'gmail') {
    try {
      const { stopGmailWatch, clearGmailWatchStateOnDisconnect } = await import(
        './engine/gmail-watch'
      );
      await stopGmailWatch(uid).catch(() => {});
      await clearGmailWatchStateOnDisconnect(uid, record?.accountEmail);
    } catch {
      // Non-fatal cleanup
    }
  }

  const tokensToAttempt = Array.from(
    new Set(
      [record?.refreshToken, record?.accessToken].filter(
        (t): t is string => typeof t === 'string' && t.trim().length > 0
      )
    )
  );

  for (const token of tokensToAttempt) {
    try {
      const res = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        revokedWithGoogle = true;
        if (token === record?.refreshToken) {
          break;
        }
      }
    } catch {
      // Best-effort revocation; local vault wipe still completes below.
    }
  }

  await deleteStoredIntegrationRecord(uid, serviceId);

  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(uid)
      .collection('integrations')
      .doc(serviceId)
      .delete();
  } catch {
    // Non-fatal if client SDK already deletes or Admin Firestore unavailable
  }

  await recordSecurityAuditLog({
    uid,
    category: 'oauth',
    action: 'oauth_disconnected',
    outcome: 'allowed',
    serviceId,
    resourceType: 'google_integration',
    resourceId: serviceId,
    summary: `Disconnected ${def.name} and wiped encrypted tokens (Google revocation: ${
      revokedWithGoogle ? 'confirmed' : 'local_wipe_only'
    }).`,
  });

  return { ok: true, revokedWithGoogle };
}
