import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FieldValue } from 'firebase-admin/firestore';
import {
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
  isAdminFirestoreQuotaCooldownActive,
  isAdminFirestoreQuotaError,
  isAdminFirestoreTimeoutError,
  markAdminFirestoreQuotaExceeded,
  withFirestoreTimeout,
} from '@/lib/server/firebase-admin';
import {
  GOOGLE_SERVICE_IDS,
  getDefaultAutomationIds,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import { safeLogWarn } from '@/lib/server/redact';

export interface StoredGoogleOAuthRecord {
  uid: string;
  serviceId: GoogleServiceId;
  status: Exclude<GoogleConnectionStatus, 'not_connected'>;
  accountEmail?: string;
  selectedAutomationIds: string[];
  grantedScopes: string[];
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: number;
  connectedAt?: number;
  lastRefreshedAt?: number;
  lastCheckedAt?: number;
  lastCheckStatus?: 'ok' | 'failed';
  lastError?: string | null;
  updatedAt: number;
}

type UserVaultMap = Partial<Record<GoogleServiceId, StoredGoogleOAuthRecord>>;

interface CachedVaultEntry {
  vault: UserVaultMap;
  loadedAtMs: number;
  hasRecords: boolean;
}

const VAULT_CACHE_TTL_MS = 120_000;
const VAULT_ERROR_CACHE_TTL_MS = 10_000;
const VAULT_FIRESTORE_READ_TIMEOUT_MS = 5_500;
const VAULT_FIRESTORE_WRITE_TIMEOUT_MS = 5_000;

declare global {
  var __flowpilotVaultMasterKey: Buffer | undefined;
  var __flowpilotOAuthVaultCache: Map<string, CachedVaultEntry> | undefined;
  var __flowpilotOAuthVaultInflight:
    | Map<string, Promise<UserVaultMap>>
    | undefined;
}

const VAULT_DIR =
  process.env.FLOWPILOT_VAULT_DIR?.trim() ||
  path.join(os.tmpdir(), 'flowpilot-oauth-vault');

export function hasPersistentEncryptionSecret(): boolean {
  const envKey =
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim();
  return Boolean(envKey && envKey.length >= 16);
}

function getVaultCache(): Map<string, CachedVaultEntry> {
  if (!globalThis.__flowpilotOAuthVaultCache) {
    globalThis.__flowpilotOAuthVaultCache = new Map();
  }
  return globalThis.__flowpilotOAuthVaultCache;
}

function getVaultInflightMap(): Map<string, Promise<UserVaultMap>> {
  if (!globalThis.__flowpilotOAuthVaultInflight) {
    globalThis.__flowpilotOAuthVaultInflight = new Map();
  }
  return globalThis.__flowpilotOAuthVaultInflight;
}

function getMasterEncryptionKey(): Buffer {
  const envKey =
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim();

  if (envKey && envKey.length >= 16) {
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        Buffer.from(envKey, 'utf8'),
        Buffer.from('flowpilot-oauth-vault-salt-v1', 'utf8'),
        Buffer.from('flowpilot-oauth-aes-256-gcm', 'utf8'),
        32
      )
    );
  }

  if (!globalThis.__flowpilotVaultMasterKey) {
    globalThis.__flowpilotVaultMasterKey = crypto.randomBytes(32);
  }
  return globalThis.__flowpilotVaultMasterKey;
}

function getUserVaultFilePath(uid: string): string {
  const safeHash = crypto
    .createHash('sha256')
    .update(`flowpilot-uid:${uid}`)
    .digest('hex');
  return path.join(VAULT_DIR, `${safeHash}.enc.json`);
}

export function deriveVaultKey(secret?: string): Buffer {
  const trimmed = secret?.trim();
  if (trimmed && trimmed.length >= 16) {
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        Buffer.from(trimmed, 'utf8'),
        Buffer.from('flowpilot-oauth-vault-salt-v1', 'utf8'),
        Buffer.from('flowpilot-oauth-aes-256-gcm', 'utf8'),
        32
      )
    );
  }
  return getMasterEncryptionKey();
}

export function encryptOAuthTokens(
  tokens: { accessToken?: string; refreshToken?: string },
  uid: string,
  serviceId: GoogleServiceId,
  secret?: string
): string {
  const key = deriveVaultKey(secret);
  const aad = `${uid}:${serviceId}`;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const plaintext = Buffer.from(JSON.stringify(tokens), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: authTag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  });
}

export function decryptOAuthTokens(
  rawPayload: string,
  uid: string,
  serviceId: GoogleServiceId,
  secret?: string
): { accessToken?: string; refreshToken?: string } {
  const key = deriveVaultKey(secret);
  const aad = `${uid}:${serviceId}`;
  const parsed = JSON.parse(rawPayload) as {
    iv?: string;
    tag?: string;
    ciphertext?: string;
  };
  if (!parsed.iv || !parsed.tag || !parsed.ciphertext) {
    throw new Error('Invalid encrypted token payload format');
  }

  const iv = Buffer.from(parsed.iv, 'base64url');
  const tag = Buffer.from(parsed.tag, 'base64url');
  const ciphertext = Buffer.from(parsed.ciphertext, 'base64url');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8')) as {
    accessToken?: string;
    refreshToken?: string;
  };
}

function encryptVaultPayload<T>(aad: string, data: T): string {
  const key = getMasterEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: authTag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  });
}

function decryptVaultPayload<T>(aad: string, raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as {
      v?: number;
      iv?: string;
      tag?: string;
      ciphertext?: string;
    };
    if (
      parsed.v !== 1 ||
      typeof parsed.iv !== 'string' ||
      typeof parsed.tag !== 'string' ||
      typeof parsed.ciphertext !== 'string'
    ) {
      return null;
    }

    const key = getMasterEncryptionKey();
    const iv = Buffer.from(parsed.iv, 'base64url');
    const tag = Buffer.from(parsed.tag, 'base64url');
    const ciphertext = Buffer.from(parsed.ciphertext, 'base64url');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    return null;
  }
}

async function readUserVaultFromFirestore(
  uid: string
): Promise<{ vault: UserVaultMap | null; timedOut: boolean; failed: boolean }> {
  if (isAdminFirestoreQuotaCooldownActive()) {
    return { vault: null, timedOut: false, failed: true };
  }

  try {
    const db = getAdminFirestore();
    const snap = await withFirestoreTimeout(
      db.collection('users').doc(uid).collection('oauthVault').get(),
      VAULT_FIRESTORE_READ_TIMEOUT_MS,
      'oauth_vault_read'
    );
    if (snap.empty) return { vault: null, timedOut: false, failed: false };

    const map: UserVaultMap = {};
    for (const docSnap of snap.docs) {
      const data = docSnap.data() as { encryptedPayload?: unknown };
      if (typeof data.encryptedPayload !== 'string') continue;
      const decrypted = decryptVaultPayload<StoredGoogleOAuthRecord>(
        `${uid}:${docSnap.id}`,
        data.encryptedPayload
      );
      if (
        decrypted &&
        decrypted.uid === uid &&
        decrypted.serviceId === docSnap.id
      ) {
        map[decrypted.serviceId] = decrypted;
      }
    }
    return {
      vault: Object.keys(map).length > 0 ? map : null,
      timedOut: false,
      failed: false,
    };
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
      return { vault: null, timedOut: false, failed: true };
    }
    if (isAdminFirestoreTimeoutError(err)) {
      safeLogWarn('oauth_vault', 'Admin Firestore OAuth vault read timed out', err);
      return { vault: null, timedOut: true, failed: true };
    }
    if (
      !isAdminFirestorePermissionError(err) &&
      !isAdminFirestoreCredentialError(err)
    ) {
      safeLogWarn('oauth_vault', 'Admin Firestore OAuth vault read failed', err);
    }
    return { vault: null, timedOut: false, failed: true };
  }
}

async function writeRecordToFirestoreVault(
  uid: string,
  serviceId: GoogleServiceId,
  record: StoredGoogleOAuthRecord | null
): Promise<void> {
  if (isAdminFirestoreQuotaCooldownActive()) {
    return;
  }

  try {
    const db = getAdminFirestore();
    const docRef = db
      .collection('users')
      .doc(uid)
      .collection('oauthVault')
      .doc(serviceId);

    if (!record) {
      await withFirestoreTimeout(
        docRef.delete(),
        VAULT_FIRESTORE_WRITE_TIMEOUT_MS,
        'oauth_vault_delete'
      );
      return;
    }

    const encryptedPayload = encryptVaultPayload(`${uid}:${serviceId}`, record);
    await withFirestoreTimeout(
      docRef.set({
        uid,
        serviceId,
        encryptedPayload,
        updatedAt: FieldValue.serverTimestamp(),
      }),
      VAULT_FIRESTORE_WRITE_TIMEOUT_MS,
      'oauth_vault_write'
    );
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
      return;
    }
    if (
      !isAdminFirestorePermissionError(err) &&
      !isAdminFirestoreCredentialError(err)
    ) {
      safeLogWarn('oauth_vault', 'Admin Firestore OAuth vault write failed', err);
    }
  }
}

async function readVaultFromTmpdir(uid: string): Promise<UserVaultMap | null> {
  try {
    const filePath = getUserVaultFilePath(uid);
    const raw = await fs.readFile(filePath, 'utf8');
    const decrypted = decryptVaultPayload<UserVaultMap>(uid, raw);
    if (!decrypted) return null;
    const verified: UserVaultMap = {};
    for (const serviceId of GOOGLE_SERVICE_IDS) {
      const rec = decrypted[serviceId];
      if (rec && rec.uid === uid && rec.serviceId === serviceId) {
        verified[serviceId] = rec;
      }
    }
    return Object.keys(verified).length > 0 ? verified : null;
  } catch {
    return null;
  }
}

async function loadUserVault(uid: string): Promise<UserVaultMap> {
  const cache = getVaultCache();
  const cached = cache.get(uid);
  const now = Date.now();
  if (cached && now - cached.loadedAtMs < VAULT_CACHE_TTL_MS) {
    return cached.vault;
  }

  const inflightMap = getVaultInflightMap();
  const existingPromise = inflightMap.get(uid);
  if (existingPromise) {
    return existingPromise;
  }

  const loadPromise = (async (): Promise<UserVaultMap> => {
    const { vault: firestoreVault, timedOut, failed } =
      await readUserVaultFromFirestore(uid);
    if (firestoreVault) {
      cache.set(uid, {
        vault: firestoreVault,
        loadedAtMs: Date.now(),
        hasRecords: true,
      });
      return firestoreVault;
    }

    if (cached && cached.hasRecords) {
      cache.set(uid, {
        ...cached,
        loadedAtMs: Date.now(),
      });
      return cached.vault;
    }

    const tmpVault = await readVaultFromTmpdir(uid);
    if (tmpVault) {
      cache.set(uid, {
        vault: tmpVault,
        loadedAtMs: Date.now(),
        hasRecords: Object.keys(tmpVault).length > 0,
      });
      return tmpVault;
    }

    const empty: UserVaultMap = {};
    // Avoid negative-caching empty state for 2 minutes after a transient timeout
    // or failure, so the next request retries promptly when Firestore recovers.
    const cacheTimestamp =
      timedOut || failed
        ? Date.now() - VAULT_CACHE_TTL_MS + VAULT_ERROR_CACHE_TTL_MS
        : Date.now();
    cache.set(uid, {
      vault: empty,
      loadedAtMs: cacheTimestamp,
      hasRecords: false,
    });
    return empty;
  })();

  inflightMap.set(uid, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (inflightMap.get(uid) === loadPromise) {
      inflightMap.delete(uid);
    }
  }
}

async function saveUserVault(uid: string, vault: UserVaultMap): Promise<void> {
  getVaultCache().set(uid, {
    vault,
    loadedAtMs: Date.now(),
    hasRecords: Object.keys(vault).length > 0,
  });

  try {
    await fs.mkdir(VAULT_DIR, { recursive: true, mode: 0o700 });
    const filePath = getUserVaultFilePath(uid);
    const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const serialized = encryptVaultPayload(uid, vault);
    await fs.writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    safeLogWarn('oauth_vault', 'Could not persist encrypted OAuth vault to tmpdir', err);
  }
}

export async function getStoredIntegrationRecord(
  uid: string,
  serviceId: GoogleServiceId
): Promise<StoredGoogleOAuthRecord | null> {
  const vault = await loadUserVault(uid);
  const record = vault[serviceId];
  if (!record || record.uid !== uid) return null;
  return record;
}

export async function listStoredIntegrationRecords(
  uid: string
): Promise<UserVaultMap> {
  const vault = await loadUserVault(uid);
  const copy: UserVaultMap = {};
  for (const serviceId of GOOGLE_SERVICE_IDS) {
    const record = vault[serviceId];
    if (record && record.uid === uid) {
      copy[serviceId] = record;
    }
  }
  return copy;
}

export async function upsertStoredIntegrationRecord(
  uid: string,
  record: StoredGoogleOAuthRecord
): Promise<void> {
  const vault = await loadUserVault(uid);
  const savedRecord: StoredGoogleOAuthRecord = {
    ...record,
    uid,
    updatedAt: Date.now(),
  };
  const nextVault: UserVaultMap = {
    ...vault,
    [record.serviceId]: savedRecord,
  };
  await Promise.all([
    saveUserVault(uid, nextVault),
    writeRecordToFirestoreVault(uid, record.serviceId, savedRecord),
  ]);
}

export async function deleteStoredIntegrationRecord(
  uid: string,
  serviceId: GoogleServiceId
): Promise<void> {
  const vault = await loadUserVault(uid);
  const nextVault: UserVaultMap = { ...vault };
  delete nextVault[serviceId];
  await Promise.all([
    saveUserVault(uid, nextVault),
    writeRecordToFirestoreVault(uid, serviceId, null),
  ]);
}

/**
 * Strips all OAuth tokens and secrets so only non-secret status metadata
 * is returned to frontend clients.
 */
export function toPublicIntegrationStatus(
  serviceId: GoogleServiceId,
  record?: StoredGoogleOAuthRecord | null
): PublicGoogleIntegrationStatus {
  if (!record) {
    return {
      serviceId,
      status: 'not_connected',
      selectedAutomationIds: getDefaultAutomationIds(serviceId),
      grantedScopes: [],
      hasRefreshToken: false,
    };
  }

  const now = Date.now();
  const hasRefreshToken = Boolean(record.refreshToken);
  let effectiveStatus: GoogleConnectionStatus = record.status;

  if (effectiveStatus === 'expired' && hasRefreshToken) {
    // Recover gracefully if an older run saved 'expired' while a refresh token exists.
    effectiveStatus = 'connected';
  } else if (
    effectiveStatus === 'connected' &&
    typeof record.expiresAt === 'number' &&
    record.expiresAt <= now
  ) {
    // Keep status as 'connected' whenever an offline refresh_token is stored —
    // the server silently refreshes short-lived 1-hour access tokens before use.
    effectiveStatus = hasRefreshToken ? 'connected' : 'expired';
  }

  return {
    serviceId,
    status: effectiveStatus,
    accountEmail: record.accountEmail,
    selectedAutomationIds:
      Array.isArray(record.selectedAutomationIds) &&
      record.selectedAutomationIds.length > 0
        ? record.selectedAutomationIds
        : getDefaultAutomationIds(serviceId),
    grantedScopes: record.grantedScopes,
    hasRefreshToken,
    tokenExpiresAt: record.expiresAt,
    connectedAt: record.connectedAt,
    lastRefreshedAt: record.lastRefreshedAt,
    lastCheckedAt: record.lastCheckedAt,
    lastCheckStatus: record.lastCheckStatus,
    lastError: record.lastError ?? null,
    updatedAt: record.updatedAt,
  };
}

export async function listPublicIntegrationStatuses(
  uid: string
): Promise<Record<GoogleServiceId, PublicGoogleIntegrationStatus>> {
  const records = await listStoredIntegrationRecords(uid);
  return {
    gmail: toPublicIntegrationStatus('gmail', records.gmail),
    drive: toPublicIntegrationStatus('drive', records.drive),
    sheets: toPublicIntegrationStatus('sheets', records.sheets),
    calendar: toPublicIntegrationStatus('calendar', records.calendar),
  };
}
