import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import {
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
  isAdminFirestoreQuotaCooldownActive,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
  withFirestoreTimeout,
} from '@/lib/server/firebase-admin';
import { redactSensitiveText, safeLogWarn } from '@/lib/server/redact';

export type SecurityAuditCategory =
  | 'auth'
  | 'oauth'
  | 'workflow'
  | 'google_api'
  | 'rate_limit'
  | 'access_control'
  | 'schedule';

export type SecurityAuditOutcome = 'allowed' | 'blocked' | 'failed';

export interface SecurityAuditLogEntry {
  id: string;
  uid: string;
  category: SecurityAuditCategory;
  action: string;
  outcome: SecurityAuditOutcome;
  summary: string;
  serviceId?: GoogleServiceId;
  resourceType?: string;
  resourceId?: string;
  actorUid?: string;
  createdAtMs: number;
}

const MAX_MEMORY_ENTRIES_PER_USER = 150;
const MAX_BUFFERED_USERS = 500;
const AUDIT_FIRESTORE_TIMEOUT_MS = 4_000;

declare global {
  var __flowpilotSecurityAuditBuffer:
    | Map<string, SecurityAuditLogEntry[]>
    | undefined;
}

function getAuditBuffer(): Map<string, SecurityAuditLogEntry[]> {
  if (!globalThis.__flowpilotSecurityAuditBuffer) {
    globalThis.__flowpilotSecurityAuditBuffer = new Map();
  }
  return globalThis.__flowpilotSecurityAuditBuffer;
}

function pushToMemoryBuffer(entry: SecurityAuditLogEntry): void {
  const buffer = getAuditBuffer();
  const list = buffer.get(entry.uid) ?? [];
  const next = [entry, ...list].slice(0, MAX_MEMORY_ENTRIES_PER_USER);
  if (buffer.has(entry.uid)) {
    buffer.delete(entry.uid);
  }
  buffer.set(entry.uid, next);
  while (buffer.size > MAX_BUFFERED_USERS) {
    const oldestKey = buffer.keys().next().value;
    if (oldestKey === undefined) break;
    buffer.delete(oldestKey);
  }
}

/**
 * Records an immutable, redacted security audit log entry under
 * `/users/{uid}/auditLogs/{logId}`.
 * NEVER logs email bodies, OAuth tokens, raw secrets, or unnecessary personal data.
 */
export async function recordSecurityAuditLog(input: {
  uid: string;
  category: SecurityAuditCategory;
  action: string;
  outcome: SecurityAuditOutcome;
  summary: string;
  serviceId?: GoogleServiceId;
  resourceType?: string;
  resourceId?: string;
  actorUid?: string;
  skipFirestore?: boolean;
}): Promise<SecurityAuditLogEntry | null> {
  const cleanUid = typeof input.uid === 'string' ? input.uid.trim() : '';
  if (!cleanUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanUid)) {
    return null;
  }

  const id = `sec_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const createdAtMs = Date.now();
  const entry: SecurityAuditLogEntry = {
    id,
    uid: cleanUid,
    category: input.category,
    action: redactSensitiveText(input.action.trim(), 80),
    outcome: input.outcome,
    summary: redactSensitiveText(input.summary.trim(), 280),
    ...(input.serviceId ? { serviceId: input.serviceId } : {}),
    ...(input.resourceType
      ? { resourceType: redactSensitiveText(input.resourceType.trim(), 64) }
      : {}),
    ...(input.resourceId
      ? { resourceId: redactSensitiveText(input.resourceId.trim(), 128) }
      : {}),
    ...(input.actorUid && input.actorUid !== cleanUid
      ? { actorUid: input.actorUid.trim().slice(0, 128) }
      : {}),
    createdAtMs,
  };

  pushToMemoryBuffer(entry);

  if (input.skipFirestore || isAdminFirestoreQuotaCooldownActive()) {
    return entry;
  }

  try {
    const db = getAdminFirestore();
    await withFirestoreTimeout(
      db
        .collection('users')
        .doc(cleanUid)
        .collection('auditLogs')
        .doc(id)
        .set({
          ...entry,
          createdAt: FieldValue.serverTimestamp(),
        }),
      AUDIT_FIRESTORE_TIMEOUT_MS,
      'security_audit_write'
    );
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    } else if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      safeLogWarn('security_audit', 'Failed to persist security audit entry', err);
    }
  }

  return entry;
}

export async function listUserSecurityAuditLogs(
  uid: string,
  limit = 50
): Promise<SecurityAuditLogEntry[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const buffered = (getAuditBuffer().get(uid) ?? []).slice(0, safeLimit);

  if (isAdminFirestoreQuotaCooldownActive()) {
    return buffered;
  }

  try {
    const db = getAdminFirestore();
    const snap = await withFirestoreTimeout(
      db
        .collection('users')
        .doc(uid)
        .collection('auditLogs')
        .orderBy('createdAtMs', 'desc')
        .limit(safeLimit)
        .get(),
      AUDIT_FIRESTORE_TIMEOUT_MS,
      'security_audit_read'
    );

    const persisted = snap.docs
      .map((docSnap) => docSnap.data() as SecurityAuditLogEntry)
      .filter((entry) => entry && entry.uid === uid);

    if (persisted.length === 0) {
      return buffered;
    }

    const mergedMap = new Map<string, SecurityAuditLogEntry>();
    for (const item of persisted) {
      mergedMap.set(item.id, item);
    }
    for (const item of buffered) {
      if (!mergedMap.has(item.id)) {
        mergedMap.set(item.id, item);
      }
    }

    return Array.from(mergedMap.values())
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, safeLimit);
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    } else if (
      !isAdminFirestoreCredentialError(err) &&
      !isAdminFirestorePermissionError(err)
    ) {
      safeLogWarn('security_audit', 'Failed to query security audit logs', err);
    }
    return buffered;
  }
}

export function resetSecurityAuditBufferForTests(): void {
  globalThis.__flowpilotSecurityAuditBuffer?.clear();
}
