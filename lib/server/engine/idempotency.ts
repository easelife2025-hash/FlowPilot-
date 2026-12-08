import crypto from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';

export type IdempotencyKind = 'trigger' | 'action';

export interface IdempotencyRecordDoc {
  uid: string;
  keyHash: string;
  rawKeyPreview: string;
  kind: IdempotencyKind;
  status: 'in_progress' | 'committed';
  executionId: string;
  workflowId: string;
  stepNumber?: number;
  actionType?: string;
  resultSummary?: string;
  driveModifiedTime?: string;
  driveOutcome?: 'organised' | 'user_skipped';
  lockedAtMs: number;
  committedAtMs?: number;
  expiresAtMs: number;
}

const ACTION_LOCK_STALE_MS = 10 * 60 * 1000; // 10 minutes
const TRIGGER_DEDUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const ACTION_DEDUP_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function hashIdempotencyKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

/**
 * Prevents duplicate trigger enqueues for the same workflow + trigger window/event.
 */
export async function claimTriggerIdempotency(params: {
  db: Firestore;
  uid: string;
  workflowId: string;
  executionId: string;
  triggerFingerprint: string;
}): Promise<{ claimed: boolean; existingExecutionId?: string }> {
  const keyHash = hashIdempotencyKey(
    `trigger:${params.uid}:${params.workflowId}:${params.triggerFingerprint}`
  );
  const docRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys')
    .doc(keyHash);

  const nowMs = Date.now();
  return params.db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (snap.exists) {
      const existing = snap.data() as Partial<IdempotencyRecordDoc>;
      if (typeof existing.expiresAtMs === 'number' && existing.expiresAtMs > nowMs) {
        return {
          claimed: false,
          existingExecutionId: existing.executionId,
        };
      }
    }

    const record: IdempotencyRecordDoc = {
      uid: params.uid,
      keyHash,
      rawKeyPreview: `trigger:${params.workflowId}:${params.triggerFingerprint}`.slice(0, 120),
      kind: 'trigger',
      status: 'committed',
      executionId: params.executionId,
      workflowId: params.workflowId,
      lockedAtMs: nowMs,
      committedAtMs: nowMs,
      expiresAtMs: nowMs + TRIGGER_DEDUP_TTL_MS,
    };

    tx.set(docRef, {
      ...record,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { claimed: true };
  });
}

/**
 * Acquires a transactional idempotency lock before an external side-effecting step runs.
 * If already committed, returns `alreadyCommitted: true` so retries NEVER duplicate emails/rows/files.
 */
export async function acquireActionIdempotencyLock(params: {
  db: Firestore;
  uid: string;
  workflowId: string;
  executionId: string;
  stepNumber: number;
  actionType: string;
  idempotencyKey: string;
}): Promise<{
  acquired: boolean;
  alreadyCommitted: boolean;
  committedSummary?: string;
  reason?: string;
}> {
  const keyHash = hashIdempotencyKey(params.idempotencyKey);
  const docRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys')
    .doc(keyHash);

  const nowMs = Date.now();
  return params.db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (snap.exists) {
      const existing = snap.data() as Partial<IdempotencyRecordDoc>;
      if (existing.status === 'committed') {
        return {
          acquired: false,
          alreadyCommitted: true,
          committedSummary:
            existing.resultSummary ||
            'Action already committed under this idempotency key.',
        };
      }
      if (
        existing.status === 'in_progress' &&
        typeof existing.lockedAtMs === 'number' &&
        nowMs - existing.lockedAtMs < ACTION_LOCK_STALE_MS &&
        existing.executionId !== params.executionId
      ) {
        return {
          acquired: false,
          alreadyCommitted: false,
          reason:
            'Action lock is currently held by another active worker execution.',
        };
      }
    }

    const lockDoc: IdempotencyRecordDoc = {
      uid: params.uid,
      keyHash,
      rawKeyPreview: params.idempotencyKey.slice(0, 120),
      kind: 'action',
      status: 'in_progress',
      executionId: params.executionId,
      workflowId: params.workflowId,
      stepNumber: params.stepNumber,
      actionType: params.actionType,
      lockedAtMs: nowMs,
      expiresAtMs: nowMs + ACTION_DEDUP_TTL_MS,
    };

    tx.set(docRef, {
      ...lockDoc,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { acquired: true, alreadyCommitted: false };
  });
}

export async function commitActionIdempotency(params: {
  db: Firestore;
  uid: string;
  idempotencyKey: string;
  resultSummary: string;
}): Promise<void> {
  const keyHash = hashIdempotencyKey(params.idempotencyKey);
  const docRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys')
    .doc(keyHash);

  await docRef.set(
    {
      status: 'committed',
      resultSummary: params.resultSummary.slice(0, 320),
      committedAtMs: Date.now(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

export async function releaseUncommittedActionLock(params: {
  db: Firestore;
  uid: string;
  idempotencyKey: string;
}): Promise<void> {
  const keyHash = hashIdempotencyKey(params.idempotencyKey);
  const docRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys')
    .doc(keyHash);

  await params.db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists) return;
    const data = snap.data() as Partial<IdempotencyRecordDoc>;
    if (data.status === 'in_progress') {
      tx.delete(docRef);
    }
  });
}

const GMAIL_REPLY_DEDUP_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

export function buildGmailReplyIdempotencyKey(
  uid: string,
  workflowId: string,
  messageId: string
): string {
  return `gmail-reply:${uid}:${workflowId}:${messageId}`;
}

/**
 * Checks which incoming Gmail message IDs have already been auto-replied to
 * by this workflow so repeated trigger polls or manual runs never double-reply.
 */
export async function getAlreadyRepliedGmailMessageIds(params: {
  db: Firestore;
  uid: string;
  workflowId: string;
  messageIds: string[];
}): Promise<Set<string>> {
  const replied = new Set<string>();
  const uniqueIds = Array.from(
    new Set(params.messageIds.filter((id) => typeof id === 'string' && id.trim().length > 0))
  );
  if (uniqueIds.length === 0) return replied;

  const colRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys');

  // Firestore getAll accepts batches of document refs efficiently
  for (let i = 0; i < uniqueIds.length; i += 30) {
    const chunk = uniqueIds.slice(i, i + 30);
    const refs = chunk.map((msgId) =>
      colRef.doc(
        hashIdempotencyKey(
          buildGmailReplyIdempotencyKey(params.uid, params.workflowId, msgId)
        )
      )
    );
    const snaps = await params.db.getAll(...refs);
    snaps.forEach((snap, idx) => {
      if (snap.exists) {
        const data = snap.data() as Partial<IdempotencyRecordDoc>;
        if (data.status === 'committed') {
          replied.add(chunk[idx]);
        }
      }
    });
  }

  return replied;
}

export async function recordGmailMessageReplied(params: {
  db: Firestore;
  uid: string;
  workflowId: string;
  executionId: string;
  messageId: string;
  toAddress: string;
  sentMessageId: string;
}): Promise<void> {
  const rawKey = buildGmailReplyIdempotencyKey(
    params.uid,
    params.workflowId,
    params.messageId
  );
  const keyHash = hashIdempotencyKey(rawKey);
  const nowMs = Date.now();
  const docRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys')
    .doc(keyHash);

  const record: IdempotencyRecordDoc = {
    uid: params.uid,
    keyHash,
    rawKeyPreview: rawKey.slice(0, 120),
    kind: 'action',
    status: 'committed',
    executionId: params.executionId,
    workflowId: params.workflowId,
    actionType: 'gmail_send_email',
    resultSummary: `Replied to ${params.toAddress} (sent ${params.sentMessageId})`.slice(0, 320),
    lockedAtMs: nowMs,
    committedAtMs: nowMs,
    expiresAtMs: nowMs + GMAIL_REPLY_DEDUP_TTL_MS,
  };

  await docRef.set({
    ...record,
    updatedAt: FieldValue.serverTimestamp(),
  });
}

const DRIVE_HANDLED_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

export function buildDriveFileHandledKey(
  uid: string,
  workflowId: string,
  fileId: string
): string {
  return `drive-file:${uid}:${workflowId}:${fileId}`;
}

export interface HandledDriveFileRecord {
  fileId: string;
  modifiedTime?: string;
  outcome: 'organised' | 'user_skipped';
}

/**
 * Checks which Drive file IDs were previously organised or explicitly skipped by the user
 * for this workflow so trigger polls and manual runs do not repeatedly propose the same unchanged file.
 */
export async function getHandledDriveFileRecords(params: {
  db: Firestore;
  uid: string;
  workflowId: string;
  fileIds: string[];
}): Promise<Map<string, HandledDriveFileRecord>> {
  const handled = new Map<string, HandledDriveFileRecord>();
  const uniqueIds = Array.from(
    new Set(
      params.fileIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
    )
  );
  if (uniqueIds.length === 0) return handled;

  const colRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys');
  const nowMs = Date.now();

  for (let i = 0; i < uniqueIds.length; i += 30) {
    const chunk = uniqueIds.slice(i, i + 30);
    const refs = chunk.map((fileId) =>
      colRef.doc(
        hashIdempotencyKey(
          buildDriveFileHandledKey(params.uid, params.workflowId, fileId)
        )
      )
    );
    const snaps = await params.db.getAll(...refs);
    snaps.forEach((snap, idx) => {
      if (!snap.exists) return;
      const data = snap.data() as Partial<IdempotencyRecordDoc>;
      if (
        data.status === 'committed' &&
        (typeof data.expiresAtMs !== 'number' || data.expiresAtMs > nowMs)
      ) {
        const fileId = chunk[idx];
        handled.set(fileId, {
          fileId,
          modifiedTime: data.driveModifiedTime,
          outcome:
            data.driveOutcome === 'user_skipped' ? 'user_skipped' : 'organised',
        });
      }
    });
  }

  return handled;
}

export async function recordDriveFilesHandled(params: {
  db: Firestore;
  uid: string;
  workflowId: string;
  executionId: string;
  files: Array<{
    fileId: string;
    fileName: string;
    modifiedTime?: string;
    outcome: 'organised' | 'user_skipped';
  }>;
}): Promise<void> {
  if (params.files.length === 0) return;

  const nowMs = Date.now();
  const colRef = params.db
    .collection('users')
    .doc(params.uid)
    .collection('idempotencyKeys');

  const batch = params.db.batch();
  for (const item of params.files.slice(0, 100)) {
    if (!item.fileId) continue;
    const rawKey = buildDriveFileHandledKey(
      params.uid,
      params.workflowId,
      item.fileId
    );
    const keyHash = hashIdempotencyKey(rawKey);
    const record: IdempotencyRecordDoc = {
      uid: params.uid,
      keyHash,
      rawKeyPreview: rawKey.slice(0, 120),
      kind: 'action',
      status: 'committed',
      executionId: params.executionId,
      workflowId: params.workflowId,
      actionType: 'drive_organize_or_rename_file',
      driveModifiedTime: item.modifiedTime,
      driveOutcome: item.outcome,
      resultSummary: `${
        item.outcome === 'user_skipped' ? 'User left in place' : 'Organised'
      }: ${item.fileName}`.slice(0, 320),
      lockedAtMs: nowMs,
      committedAtMs: nowMs,
      expiresAtMs: nowMs + DRIVE_HANDLED_TTL_MS,
    };

    batch.set(
      colRef.doc(keyHash),
      {
        ...record,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  await batch.commit();
}
