import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import type { GmailSyncDiagnostic } from '@/lib/engine/types';
import {
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
  isAdminFirestoreQuotaCooldownActive,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
} from '@/lib/server/firebase-admin';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import { refreshGoogleAccessToken } from '@/lib/server/google-oauth';
import { safeLogWarn } from '@/lib/server/redact';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

const GMAIL_WATCH_COLLECTION = 'gmailWatch';
const GMAIL_WATCH_STATE_DOC = 'state';
const GMAIL_WATCH_LOOKUP_COLLECTION = 'gmailWatchLookup';
const WATCH_CACHE_TTL_MS = 120_000;
const WATCH_TMP_DIR =
  process.env.FLOWPILOT_WATCH_DIR?.trim() ||
  path.join(os.tmpdir(), 'flowpilot-gmail-watch');

interface StoredGmailWatchState {
  uid: string;
  accountEmail?: string;
  topicName?: string;
  watchActive: boolean;
  historyId?: string;
  lastHistoryId?: string;
  expirationMs?: number;
  lastSyncedAtMs?: number;
  lastError?: string | null;
  updatedAtMs: number;
}

interface CachedWatchEntry {
  state: StoredGmailWatchState | null;
  loadedAtMs: number;
}

declare global {
  var __flowpilotGmailWatchCache: Map<string, CachedWatchEntry> | undefined;
}

function getWatchCache(): Map<string, CachedWatchEntry> {
  if (!globalThis.__flowpilotGmailWatchCache) {
    globalThis.__flowpilotGmailWatchCache = new Map();
  }
  return globalThis.__flowpilotGmailWatchCache;
}

function getWatchTmpFilePath(uid: string): string {
  const safeHash = crypto
    .createHash('sha256')
    .update(`flowpilot-watch:${uid}`)
    .digest('hex');
  return path.join(WATCH_TMP_DIR, `${safeHash}.json`);
}

async function readWatchStateFromTmpdir(
  uid: string
): Promise<StoredGmailWatchState | null> {
  try {
    const raw = await fs.readFile(getWatchTmpFilePath(uid), 'utf8');
    const parsed = JSON.parse(raw) as StoredGmailWatchState;
    if (parsed && parsed.uid === uid) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeWatchStateToTmpdir(
  uid: string,
  state: StoredGmailWatchState | null
): Promise<void> {
  try {
    if (!state) {
      await fs.unlink(getWatchTmpFilePath(uid)).catch(() => {});
      return;
    }
    await fs.mkdir(WATCH_TMP_DIR, { recursive: true, mode: 0o700 });
    const filePath = getWatchTmpFilePath(uid);
    const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(state), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmpPath, filePath);
  } catch {
    // Non-fatal tmpdir fallback write
  }
}

export function hashGmailAddress(email: string): string {
  return crypto
    .createHash('sha256')
    .update(email.trim().toLowerCase())
    .digest('hex');
}

export function getGmailPubSubTopic(): string | null {
  const raw = process.env.GMAIL_PUBSUB_TOPIC?.trim();
  if (!raw) return null;
  if (!/^projects\/[^/]+\/topics\/[^/]+$/.test(raw)) {
    return null;
  }
  return raw;
}

export function isGmailPubSubConfigured(): boolean {
  return getGmailPubSubTopic() !== null;
}

export function isPubSubVerificationConfigured(): boolean {
  return Boolean(process.env.GMAIL_PUBSUB_VERIFICATION_TOKEN?.trim());
}

export function verifyPubSubWebhookRequest(req: NextRequest): {
  configured: boolean;
  authorized: boolean;
} {
  const expected = process.env.GMAIL_PUBSUB_VERIFICATION_TOKEN?.trim();
  if (!expected) {
    return { configured: false, authorized: false };
  }

  const headerToken = req.headers.get('x-goog-channel-token')?.trim() || '';
  const queryToken = req.nextUrl.searchParams.get('token')?.trim() || '';
  const authHeader = req.headers.get('authorization')?.trim() || '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';

  const candidates = [headerToken, queryToken, bearerToken].filter(
    (c) => c.length > 0
  );

  const expectedBuf = Buffer.from(expected, 'utf8');
  for (const candidate of candidates) {
    const candidateBuf = Buffer.from(candidate, 'utf8');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { configured: true, authorized: true };
    }
  }

  return { configured: true, authorized: false };
}

async function readWatchStateDoc(
  uid: string
): Promise<StoredGmailWatchState | null> {
  const cache = getWatchCache();
  const cached = cache.get(uid);
  const now = Date.now();
  if (cached && now - cached.loadedAtMs < WATCH_CACHE_TTL_MS) {
    return cached.state;
  }

  if (!isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      const snap = await db
        .collection('users')
        .doc(uid)
        .collection(GMAIL_WATCH_COLLECTION)
        .doc(GMAIL_WATCH_STATE_DOC)
        .get();
      if (snap.exists) {
        const state = snap.data() as StoredGmailWatchState;
        cache.set(uid, { state, loadedAtMs: now });
        await writeWatchStateToTmpdir(uid, state);
        return state;
      }
      // Firestore doc explicitly absent: check if we have a newer local state from a quota-blocked write
      const tmpState = await readWatchStateFromTmpdir(uid);
      if (tmpState && tmpState.updatedAtMs > now - 24 * 60 * 60 * 1000) {
        cache.set(uid, { state: tmpState, loadedAtMs: now });
        return tmpState;
      }
      cache.set(uid, { state: null, loadedAtMs: now });
      return null;
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) {
        markAdminFirestoreQuotaExceeded();
      } else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('gmail_watch', 'Could not read Gmail watch state', err);
      }
    }
  }

  if (cached?.state) {
    cache.set(uid, { state: cached.state, loadedAtMs: now });
    return cached.state;
  }

  const tmpFallback = await readWatchStateFromTmpdir(uid);
  cache.set(uid, { state: tmpFallback, loadedAtMs: now });
  return tmpFallback;
}

async function writeWatchStateDoc(
  uid: string,
  state: StoredGmailWatchState
): Promise<{ persistedToFirestore: boolean; quotaExceeded: boolean }> {
  getWatchCache().set(uid, { state, loadedAtMs: Date.now() });
  await writeWatchStateToTmpdir(uid, state);

  if (isAdminFirestoreQuotaCooldownActive()) {
    return { persistedToFirestore: false, quotaExceeded: true };
  }

  try {
    const db = getAdminFirestore();
    const cleanState = Object.fromEntries(
      Object.entries(state).filter(([, value]) => value !== undefined)
    );
    await db
      .collection('users')
      .doc(uid)
      .collection(GMAIL_WATCH_COLLECTION)
      .doc(GMAIL_WATCH_STATE_DOC)
      .set(cleanState, { merge: true });
    return { persistedToFirestore: true, quotaExceeded: false };
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
      return { persistedToFirestore: false, quotaExceeded: true };
    }
    if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      safeLogWarn('gmail_watch', 'Could not persist Gmail watch state', err);
    }
    return { persistedToFirestore: false, quotaExceeded: false };
  }
}

function buildSyncDiagnosticFromState(
  state: StoredGmailWatchState | null,
  pubsubConfigured: boolean,
  extraWarning?: string
): GmailSyncDiagnostic {
  const now = Date.now();
  const watchActive = Boolean(
    pubsubConfigured &&
      state?.watchActive &&
      typeof state.expirationMs === 'number' &&
      state.expirationMs > now
  );

  if (watchActive && state) {
    const baseSummary = `Gmail Pub/Sub push notifications active (expires ${new Date(
      state.expirationMs!
    ).toLocaleDateString()}). Background polling remains active as a safety net.`;
    return {
      mode: 'push_active',
      pubsubConfigured,
      watchActive: true,
      watchExpirationMs: state.expirationMs,
      lastHistoryId: state.lastHistoryId || state.historyId,
      lastSyncedAtMs: state.lastSyncedAtMs,
      lastError: state.lastError ?? undefined,
      summary: extraWarning ? `${baseSummary} ${extraWarning}` : baseSummary,
    };
  }

  const baseSummary = pubsubConfigured
    ? 'Background polling fallback is active. Enable Gmail Push Watch in the Connection Centre for instant webhook delivery.'
    : 'Background polling fallback is active (GMAIL_PUBSUB_TOPIC not configured; scheduled & manual trigger scans monitor your inbox reliably).';

  return {
    mode: 'polling_fallback',
    pubsubConfigured,
    watchActive: false,
    watchExpirationMs: state?.expirationMs,
    lastHistoryId: state?.lastHistoryId || state?.historyId,
    lastSyncedAtMs: state?.lastSyncedAtMs,
    lastError: state?.lastError ?? undefined,
    summary: extraWarning ? `${baseSummary} ${extraWarning}` : baseSummary,
  };
}

export async function getUserGmailSyncDiagnostics(
  uid: string
): Promise<GmailSyncDiagnostic> {
  const pubsubConfigured = isGmailPubSubConfigured();
  const state = await readWatchStateDoc(uid);
  return buildSyncDiagnosticFromState(state, pubsubConfigured);
}

async function getValidGmailToken(
  uid: string,
  forceRefresh = false
): Promise<{
  accessToken: string;
  accountEmail?: string;
}> {
  let record = await getStoredIntegrationRecord(uid, 'gmail');
  if (!record || (!record.accessToken && !record.refreshToken)) {
    throw new Error('Gmail is not connected.');
  }

  if (record.uid !== uid) {
    void recordSecurityAuditLog({
      uid,
      category: 'access_control',
      action: 'gmail_watch_ownership_denied',
      outcome: 'blocked',
      serviceId: 'gmail',
      summary: 'Blocked Gmail watch token read because stored integration owner did not match user.',
    });
    throw new Error('Gmail ownership verification failed.');
  }

  if (
    !record.grantedScopes.includes('https://www.googleapis.com/auth/gmail.readonly')
  ) {
    throw new Error(
      'Gmail read permission (gmail.readonly) is required to configure inbox sync.'
    );
  }

  const expiringSoon =
    !record.accessToken ||
    typeof record.expiresAt !== 'number' ||
    record.expiresAt - Date.now() <= 60_000;

  if (forceRefresh || expiringSoon) {
    record = await refreshGoogleAccessToken(uid, 'gmail');
  }

  if (!record.accessToken) {
    throw new Error('Could not obtain a valid Gmail OAuth access token.');
  }

  return {
    accessToken: record.accessToken,
    accountEmail: record.accountEmail,
  };
}

async function fetchGmailProfileInfo(
  uid: string
): Promise<{ emailAddress?: string; historyId?: string }> {
  const fetchOnce = async (forceRefresh: boolean) => {
    const { accessToken } = await getValidGmailToken(uid, forceRefresh);
    return fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    });
  };

  let res = await fetchOnce(false);
  if (res.status === 401) {
    res = await fetchOnce(true);
  }
  if (!res.ok) return {};
  return (await res.json().catch(() => ({}))) as {
    emailAddress?: string;
    historyId?: string;
  };
}

export async function startOrRenewGmailWatch(
  uid: string
): Promise<GmailSyncDiagnostic> {
  const topicName = getGmailPubSubTopic();
  if (!topicName) {
    const now = Date.now();
    await writeWatchStateDoc(uid, {
      uid,
      watchActive: false,
      lastError:
        'GMAIL_PUBSUB_TOPIC is not configured on the server. Background polling remains active.',
      updatedAtMs: now,
    });
    throw new Error(
      'Gmail Push Watch is not configured on this server (GMAIL_PUBSUB_TOPIC is missing or invalid). Background polling remains active.'
    );
  }

  const callWatch = async (forceRefresh: boolean) => {
    const { accessToken, accountEmail } = await getValidGmailToken(
      uid,
      forceRefresh
    );
    const res = await fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/watch',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          topicName,
          labelIds: ['INBOX'],
          labelFilterBehavior: 'INCLUDE',
        }),
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
      }
    );
    return { res, accountEmail };
  };

  let attempt = await callWatch(false);
  if (attempt.res.status === 401) {
    attempt = await callWatch(true);
  }

  if (!attempt.res.ok) {
    const body = (await attempt.res.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    const errMsg =
      body.error?.message ||
      `Gmail watch registration failed with HTTP ${attempt.res.status}. Background polling remains active.`;

    await writeWatchStateDoc(uid, {
      uid,
      accountEmail: attempt.accountEmail,
      topicName,
      watchActive: false,
      lastError: errMsg.slice(0, 300),
      updatedAtMs: Date.now(),
    });

    throw new Error(errMsg);
  }

  const payload = (await attempt.res.json().catch(() => ({}))) as {
    historyId?: string;
    expiration?: string;
  };

  let emailAddress = attempt.accountEmail;
  if (!emailAddress) {
    const profile = await fetchGmailProfileInfo(uid);
    emailAddress = profile.emailAddress;
  }

  const parsedExp = payload.expiration
    ? Number.parseInt(payload.expiration, 10)
    : Number.NaN;
  const expirationMs =
    Number.isFinite(parsedExp) && parsedExp > Date.now()
      ? parsedExp
      : Date.now() + 6 * 24 * 60 * 60 * 1000;
  const now = Date.now();

  const nextState: StoredGmailWatchState = {
    uid,
    accountEmail: emailAddress,
    topicName,
    watchActive: true,
    historyId: payload.historyId,
    lastHistoryId: payload.historyId,
    expirationMs,
    lastSyncedAtMs: now,
    lastError: null,
    updatedAtMs: now,
  };

  const writeResult = await writeWatchStateDoc(uid, nextState);

  if (emailAddress && !isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      await db
        .collection(GMAIL_WATCH_LOOKUP_COLLECTION)
        .doc(hashGmailAddress(emailAddress))
        .set({
          uid,
          updatedAtMs: now,
        });
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) {
        markAdminFirestoreQuotaExceeded();
      } else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('gmail_watch', 'Failed to store Gmail watch email lookup', err);
      }
    }
  }

  const warning = writeResult.quotaExceeded
    ? 'Note: Firestore free-tier daily quota is currently exhausted (resets midnight Pacific), so watch state is cached locally on this server instance.'
    : undefined;

  return buildSyncDiagnosticFromState(nextState, true, warning);
}

export async function stopGmailWatch(
  uid: string
): Promise<GmailSyncDiagnostic> {
  const existing = await readWatchStateDoc(uid);

  try {
    const { accessToken } = await getValidGmailToken(uid, false);
    const res = await fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/stop',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
      }
    );
    if (res.status === 401) {
      const refreshed = await getValidGmailToken(uid, true);
      await fetch('https://gmail.googleapis.com/gmail/v1/users/me/stop', {
        method: 'POST',
        headers: { Authorization: `Bearer ${refreshed.accessToken}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
      });
    }
  } catch {
    // Best-effort stop if token already revoked or disconnected
  }

  const nextState: StoredGmailWatchState = {
    ...(existing ?? { uid }),
    uid,
    watchActive: false,
    lastError: null,
    updatedAtMs: Date.now(),
  };
  await writeWatchStateDoc(uid, nextState);

  if (existing?.accountEmail && !isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      await db
        .collection(GMAIL_WATCH_LOOKUP_COLLECTION)
        .doc(hashGmailAddress(existing.accountEmail))
        .delete();
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) {
        markAdminFirestoreQuotaExceeded();
      }
    }
  }

  return buildSyncDiagnosticFromState(nextState, isGmailPubSubConfigured());
}

export async function clearGmailWatchStateOnDisconnect(
  uid: string,
  accountEmail?: string
): Promise<void> {
  const existing = await readWatchStateDoc(uid);
  const emailToDelete = accountEmail || existing?.accountEmail;

  getWatchCache().set(uid, { state: null, loadedAtMs: Date.now() });
  await writeWatchStateToTmpdir(uid, null);

  if (isAdminFirestoreQuotaCooldownActive()) {
    return;
  }

  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(uid)
      .collection(GMAIL_WATCH_COLLECTION)
      .doc(GMAIL_WATCH_STATE_DOC)
      .delete();

    if (emailToDelete) {
      await db
        .collection(GMAIL_WATCH_LOOKUP_COLLECTION)
        .doc(hashGmailAddress(emailToDelete))
        .delete();
    }
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    }
    // Non-fatal cleanup when disconnecting
  }
}

export async function resolveUidFromGmailAddress(
  email: string
): Promise<string | null> {
  if (!email.trim()) return null;
  if (isAdminFirestoreQuotaCooldownActive()) return null;
  try {
    const db = getAdminFirestore();
    const snap = await db
      .collection(GMAIL_WATCH_LOOKUP_COLLECTION)
      .doc(hashGmailAddress(email))
      .get();
    if (!snap.exists) return null;
    const data = snap.data() as { uid?: unknown };
    return typeof data.uid === 'string' && data.uid ? data.uid : null;
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
      return null;
    }
    if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      safeLogWarn('gmail_watch', 'Gmail watch lookup failed', err);
    }
    return null;
  }
}

export async function recordWatchSyncCursor(
  uid: string,
  historyId?: string
): Promise<void> {
  const now = Date.now();
  const cached = getWatchCache().get(uid)?.state;
  const trimmedHistory = historyId?.trim();
  if (
    cached &&
    cached.lastHistoryId === trimmedHistory &&
    cached.lastSyncedAtMs &&
    now - cached.lastSyncedAtMs < 60_000
  ) {
    return;
  }

  const nextState: StoredGmailWatchState = {
    ...(cached ?? { uid, watchActive: false }),
    uid,
    lastSyncedAtMs: now,
    updatedAtMs: now,
    ...(trimmedHistory ? { lastHistoryId: trimmedHistory } : {}),
  };
  getWatchCache().set(uid, { state: nextState, loadedAtMs: now });
  await writeWatchStateToTmpdir(uid, nextState);

  if (isAdminFirestoreQuotaCooldownActive()) {
    return;
  }

  const patch: Partial<StoredGmailWatchState> & {
    uid: string;
    updatedAtMs: number;
  } = {
    uid,
    lastSyncedAtMs: now,
    updatedAtMs: now,
  };
  if (trimmedHistory) {
    patch.lastHistoryId = trimmedHistory;
  }
  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(uid)
      .collection(GMAIL_WATCH_COLLECTION)
      .doc(GMAIL_WATCH_STATE_DOC)
      .set(patch, { merge: true });
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    }
  }
}

export async function fetchGmailHistoryDelta(
  uid: string,
  incomingHistoryId: string
): Promise<{
  messageIds: string[];
  latestHistoryId?: string;
  resetRequired: boolean;
}> {
  const existing = await readWatchStateDoc(uid);
  const startHistoryId =
    existing?.lastHistoryId || existing?.historyId || incomingHistoryId;

  const messageIds = new Set<string>();
  let pageToken: string | undefined;
  let latestHistoryId = incomingHistoryId;
  let pages = 0;

  while (pages < 5) {
    pages += 1;
    const qs = new URLSearchParams({
      startHistoryId,
      historyTypes: 'messageAdded',
      maxResults: '50',
    });
    if (pageToken) {
      qs.set('pageToken', pageToken);
    }

    const runFetch = async (forceRefresh: boolean) => {
      const { accessToken } = await getValidGmailToken(uid, forceRefresh);
      return fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/history?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
        }
      );
    };

    let res = await runFetch(false);
    if (res.status === 401) {
      res = await runFetch(true);
    }

    if (res.status === 404) {
      const profile = await fetchGmailProfileInfo(uid);
      const resetHistoryId = profile.historyId || incomingHistoryId;
      await recordWatchSyncCursor(uid, resetHistoryId);
      return {
        messageIds: [],
        latestHistoryId: resetHistoryId,
        resetRequired: true,
      };
    }

    if (!res.ok) {
      break;
    }

    const payload = (await res.json().catch(() => ({}))) as {
      history?: Array<{
        id?: string;
        messagesAdded?: Array<{ message?: { id?: string } }>;
      }>;
      historyId?: string;
      nextPageToken?: string;
    };

    if (payload.historyId) {
      latestHistoryId = payload.historyId;
    }

    for (const h of payload.history ?? []) {
      for (const added of h.messagesAdded ?? []) {
        if (added.message?.id) {
          messageIds.add(added.message.id);
        }
      }
    }

    if (!payload.nextPageToken) break;
    pageToken = payload.nextPageToken;
  }

  await recordWatchSyncCursor(uid, latestHistoryId);
  return {
    messageIds: Array.from(messageIds),
    latestHistoryId,
    resetRequired: false,
  };
}
