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
