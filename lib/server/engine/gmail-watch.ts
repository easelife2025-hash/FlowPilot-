import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import type { GmailSyncDiagnostic } from '@/lib/engine/types';
import {
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
} from '@/lib/server/firebase-admin';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import { refreshGoogleAccessToken } from '@/lib/server/google-oauth';

const GMAIL_WATCH_COLLECTION = 'gmailWatch';
const GMAIL_WATCH_STATE_DOC = 'state';
const GMAIL_WATCH_LOOKUP_COLLECTION = 'gmailWatchLookup';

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
  try {
    const db = getAdminFirestore();
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection(GMAIL_WATCH_COLLECTION)
      .doc(GMAIL_WATCH_STATE_DOC)
      .get();
    if (!snap.exists) return null;
    return snap.data() as StoredGmailWatchState;
  } catch (err) {
    if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      console.warn('Could not read Gmail watch state:', err);
    }
    return null;
  }
}

async function writeWatchStateDoc(
  uid: string,
  state: StoredGmailWatchState
): Promise<void> {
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
  } catch (err) {
    if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      console.warn('Could not persist Gmail watch state:', err);
    }
  }
}

export async function getUserGmailSyncDiagnostics(
  uid: string
): Promise<GmailSyncDiagnostic> {
  const pubsubConfigured = isGmailPubSubConfigured();
  const state = await readWatchStateDoc(uid);
  const now = Date.now();
  const watchActive = Boolean(
    pubsubConfigured &&
      state?.watchActive &&
      typeof state.expirationMs === 'number' &&
      state.expirationMs > now
  );

  if (watchActive && state) {
    return {
      mode: 'push_active',
      pubsubConfigured,
      watchActive: true,
      watchExpirationMs: state.expirationMs,
      lastHistoryId: state.lastHistoryId || state.historyId,
      lastSyncedAtMs: state.lastSyncedAtMs,
      lastError: state.lastError ?? undefined,
      summary: `Gmail Pub/Sub push notifications active (expires ${new Date(
        state.expirationMs!
      ).toLocaleDateString()}). Background polling remains active as a safety net.`,
    };
  }

  return {
    mode: 'polling_fallback',
    pubsubConfigured,
    watchActive: false,
    watchExpirationMs: state?.expirationMs,
    lastHistoryId: state?.lastHistoryId || state?.historyId,
    lastSyncedAtMs: state?.lastSyncedAtMs,
    lastError: state?.lastError ?? undefined,
    summary: pubsubConfigured
      ? 'Background polling fallback is active. Enable Gmail Push Watch in the Connection Centre for instant webhook delivery.'
      : 'Background polling fallback is active (GMAIL_PUBSUB_TOPIC not configured; scheduled & manual trigger scans monitor your inbox reliably).',
  };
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
      lastError: null,
      updatedAtMs: now,
    });
    return getUserGmailSyncDiagnostics(uid);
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
      `Gmail watch registration failed with HTTP ${attempt.res.status}. Falling back to background polling.`;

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

  const expirationMs = payload.expiration
    ? Number.parseInt(payload.expiration, 10)
    : Date.now() + 6 * 24 * 60 * 60 * 1000;
  const now = Date.now();

  await writeWatchStateDoc(uid, {
    uid,
    accountEmail: emailAddress,
    topicName,
    watchActive: true,
    historyId: payload.historyId,
    lastHistoryId: payload.historyId,
    ...(Number.isFinite(expirationMs) ? { expirationMs } : {}),
    lastSyncedAtMs: now,
    lastError: null,
    updatedAtMs: now,
  });

  if (emailAddress) {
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
      if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        console.warn('Failed to store Gmail watch email lookup:', err);
      }
    }
  }

  return getUserGmailSyncDiagnostics(uid);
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
      }
    );
    if (res.status === 401) {
      const refreshed = await getValidGmailToken(uid, true);
      await fetch('https://gmail.googleapis.com/gmail/v1/users/me/stop', {
        method: 'POST',
        headers: { Authorization: `Bearer ${refreshed.accessToken}` },
        cache: 'no-store',
      });
    }
  } catch {
    // Best-effort stop if token already revoked or disconnected
  }

  await writeWatchStateDoc(uid, {
    uid,
    watchActive: false,
    lastError: null,
    updatedAtMs: Date.now(),
  });

  if (existing?.accountEmail) {
    try {
      const db = getAdminFirestore();
      await db
        .collection(GMAIL_WATCH_LOOKUP_COLLECTION)
        .doc(hashGmailAddress(existing.accountEmail))
        .delete();
    } catch {
      // Ignore cleanup errors
    }
  }

  return getUserGmailSyncDiagnostics(uid);
}

export async function clearGmailWatchStateOnDisconnect(
  uid: string,
  accountEmail?: string
): Promise<void> {
  const existing = await readWatchStateDoc(uid);
  const emailToDelete = accountEmail || existing?.accountEmail;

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
  } catch {
    // Non-fatal cleanup when disconnecting
  }
}

export async function resolveUidFromGmailAddress(
  email: string
): Promise<string | null> {
  if (!email.trim()) return null;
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
    if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      console.warn('Gmail watch lookup failed:', err);
    }
    return null;
  }
}

export async function recordWatchSyncCursor(
  uid: string,
  historyId?: string
): Promise<void> {
  const now = Date.now();
  const patch: Partial<StoredGmailWatchState> & { uid: string; updatedAtMs: number } = {
    uid,
    lastSyncedAtMs: now,
    updatedAtMs: now,
  };
  if (historyId && historyId.trim()) {
    patch.lastHistoryId = historyId.trim();
  }
  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(uid)
      .collection(GMAIL_WATCH_COLLECTION)
      .doc(GMAIL_WATCH_STATE_DOC)
      .set(patch, { merge: true });
  } catch {
    // Non-fatal cursor sync update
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
