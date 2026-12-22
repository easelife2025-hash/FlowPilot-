import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  AssistantConversationRecord,
  AssistantConversationSummary,
  AssistantExecutionBreakdown,
  AssistantExecutionRecord,
  AssistantExecutionStage,
  AssistantMessage,
  AssistantOutcomeSummary,
  AssistantRequirementCheck,
} from '@/lib/assistant/types';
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

const HISTORY_FIRESTORE_TIMEOUT_MS = 4_500;

const MAX_CONVERSATIONS_PER_USER = 40;
const MAX_MESSAGES_PER_CONVERSATION = 40;
const MAX_EXECUTIONS_PER_USER = 80;

declare global {
  var __flowpilotAssistantConversations:
    | Map<string, Map<string, AssistantConversationRecord>>
    | undefined;
  var __flowpilotAssistantExecutions:
    | Map<string, Map<string, AssistantExecutionRecord>>
    | undefined;
}

function getConversationStore(): Map<string, Map<string, AssistantConversationRecord>> {
  if (!globalThis.__flowpilotAssistantConversations) {
    globalThis.__flowpilotAssistantConversations = new Map();
  }
  return globalThis.__flowpilotAssistantConversations;
}

function getExecutionStore(): Map<string, Map<string, AssistantExecutionRecord>> {
  if (!globalThis.__flowpilotAssistantExecutions) {
    globalThis.__flowpilotAssistantExecutions = new Map();
  }
  return globalThis.__flowpilotAssistantExecutions;
}

function sanitizeId(raw: string, prefix: string): string {
  const clean = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  return clean.length >= 2 ? clean : `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function deriveConversationTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New conversation';
  return cleaned.length > 68 ? `${cleaned.slice(0, 65).trim()}…` : cleaned;
}

/**
 * Computes a deterministic fingerprint for an execution outcome so repeated
 * identical checks (same request + same status + same results/duplicates)
 * update the existing execution history entry instead of duplicating it.
 */
export function computeAssistantExecutionFingerprint(params: {
  uid: string;
  requestedPrompt: string;
  status: AssistantExecutionRecord['status'];
  breakdown: AssistantExecutionBreakdown;
}): string {
  const normalizedPrompt = params.requestedPrompt
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);

  const signature = {
    uid: params.uid,
    prompt: normalizedPrompt,
    status: params.status,
    completed: params.breakdown.completedActions
      .map((a) => `${a.serviceId}:${a.label}:${a.count ?? 0}`)
      .sort(),
    skipped: params.breakdown.skippedDuplicates
      .map((s) => `${s.serviceId}:${s.title}`)
      .sort(),
    failed: params.breakdown.failedActions
      .map((f) => `${f.serviceId}:${f.label}:${f.detail.slice(0, 80)}`)
      .sort(),
    pending: params.breakdown.pendingApprovals
      .map((p) => `${p.serviceId}:${p.label}:${p.targetResource}`)
      .sort(),
    folders: params.breakdown.destinationFolders
      .map((f) => `${f.path}:${f.count}`)
      .sort(),
    links: params.breakdown.resourceLinks.map((l) => l.href).sort(),
  };

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(signature))
    .digest('hex')
    .slice(0, 32);
}

function compactMessageForStorage(msg: AssistantMessage): AssistantMessage {
  return {
    id: msg.id,
    role: msg.role,
    text: redactSensitiveText(msg.text || '', 2000),
    createdAtMs: msg.createdAtMs,
    ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
    ...(msg.turnId ? { turnId: msg.turnId } : {}),
    ...(msg.executionId ? { executionId: msg.executionId } : {}),
    ...(msg.status ? { status: msg.status } : {}),
    ...(msg.requiredServices ? { requiredServices: msg.requiredServices } : {}),
    ...(msg.missingServices ? { missingServices: msg.missingServices } : {}),
    ...(msg.clarificationQuestions
      ? { clarificationQuestions: msg.clarificationQuestions.slice(0, 1) }
      : {}),
    ...(msg.steps ? { steps: msg.steps.slice(0, 10) } : {}),
    ...(msg.stages ? { stages: msg.stages.slice(-24) } : {}),
    ...(msg.breakdown ? { breakdown: msg.breakdown } : {}),
    ...(msg.results ? { results: msg.results.slice(0, 30) } : {}),
    ...(msg.approvals ? { approvals: msg.approvals.slice(0, 10) } : {}),
    ...(msg.requirements ? { requirements: msg.requirements.slice(0, 10) } : {}),
    ...(msg.outcome ? { outcome: msg.outcome } : {}),
    ...(msg.originalPrompt
      ? { originalPrompt: redactSensitiveText(msg.originalPrompt, 600) }
      : {}),
    ...(msg.deduplicatedFromExisting
      ? { deduplicatedFromExisting: msg.deduplicatedFromExisting }
      : {}),
    ...(typeof msg.occurrenceCount === 'number'
      ? { occurrenceCount: msg.occurrenceCount }
      : {}),
  };
}

function getUserConversationMap(uid: string): Map<string, AssistantConversationRecord> {
  const store = getConversationStore();
  let map = store.get(uid);
  if (!map) {
    map = new Map();
    store.set(uid, map);
  }
  return map;
}

function getUserExecutionMap(uid: string): Map<string, AssistantExecutionRecord> {
  const store = getExecutionStore();
  let map = store.get(uid);
  if (!map) {
    map = new Map();
    store.set(uid, map);
  }
  return map;
}

export async function upsertAssistantConversationTurn(params: {
  uid: string;
  conversationId: string;
  title?: string;
  turnId: string;
  userText: string;
  assistantMessage: AssistantMessage;
  skipFirestore?: boolean;
}): Promise<AssistantConversationRecord> {
  const uid = sanitizeId(params.uid, 'user');
  const conversationId = sanitizeId(params.conversationId, 'conv');
  const now = Date.now();
  const userMap = getUserConversationMap(uid);

  let existing = userMap.get(conversationId) ?? null;

  if (!existing && !params.skipFirestore && !isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      const snap = await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantConversations')
          .doc(conversationId)
          .get(),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_conversation_read'
      );
      if (snap.exists) {
        const data = snap.data() as AssistantConversationRecord;
        if (data && data.uid === uid) {
          existing = data;
        }
      }
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to read conversation', err);
      }
    }
  }

  const prevMessages = existing?.messages ? [...existing.messages] : [];
  const nextMessages = [...prevMessages];

  const userMsgId = `u_${params.turnId}`;
  if (!nextMessages.some((m) => m.id === userMsgId) && params.userText.trim()) {
    nextMessages.push(
      compactMessageForStorage({
        id: userMsgId,
        role: 'user',
        text: params.userText.trim(),
        createdAtMs: now - 1,
        conversationId,
        turnId: params.turnId,
      })
    );
  }

  const cleanAssistantMsg = compactMessageForStorage({
    ...params.assistantMessage,
    conversationId,
    turnId: params.turnId,
  });
  const existingAssistantIdx = nextMessages.findIndex(
    (m) => m.role === 'assistant' && m.turnId === params.turnId
  );
  if (existingAssistantIdx >= 0) {
    nextMessages[existingAssistantIdx] = cleanAssistantMsg;
  } else {
    nextMessages.push(cleanAssistantMsg);
  }

  const boundedMessages = nextMessages.slice(-MAX_MESSAGES_PER_CONVERSATION);
  const title =
    existing?.title ||
    (params.title?.trim()
      ? deriveConversationTitle(params.title)
      : deriveConversationTitle(params.userText));

  const record: AssistantConversationRecord = {
    id: conversationId,
    uid,
    title,
    messageCount: boundedMessages.length,
    lastTurnId: params.turnId,
    lastPreview: redactSensitiveText(cleanAssistantMsg.text || params.userText, 180),
    createdAtMs: existing?.createdAtMs ?? now,
    updatedAtMs: now,
    messages: boundedMessages,
  };

  userMap.set(conversationId, record);
  if (userMap.size > MAX_CONVERSATIONS_PER_USER) {
    const oldest = Array.from(userMap.values()).sort(
      (a, b) => a.updatedAtMs - b.updatedAtMs
    )[0];
    if (oldest) userMap.delete(oldest.id);
  }

  if (!params.skipFirestore && !isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantConversations')
          .doc(conversationId)
          .set({
            ...record,
            updatedAt: FieldValue.serverTimestamp(),
            ...(existing ? {} : { createdAt: FieldValue.serverTimestamp() }),
          }),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_conversation_write'
      );
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to persist conversation', err);
      }
    }
  }

  return record;
}

export async function recordAssistantExecution(params: {
  uid: string;
  conversationId: string;
  turnId: string;
  requestedPrompt: string;
  status: AssistantExecutionRecord['status'];
  summary: string;
  stages: AssistantExecutionStage[];
  breakdown: AssistantExecutionBreakdown;
  requirements: AssistantRequirementCheck[];
  outcome: AssistantOutcomeSummary;
  skipFirestore?: boolean;
}): Promise<{ record: AssistantExecutionRecord; deduplicatedFromExisting: boolean }> {
  const uid = sanitizeId(params.uid, 'user');
  const conversationId = sanitizeId(params.conversationId, 'conv');
  const now = Date.now();
  const requestFingerprint = computeAssistantExecutionFingerprint({
    uid,
    requestedPrompt: params.requestedPrompt,
    status: params.status,
    breakdown: params.breakdown,
  });

  const userMap = getUserExecutionMap(uid);
  let match: AssistantExecutionRecord | null =
    Array.from(userMap.values()).find(
      (rec) => rec.requestFingerprint === requestFingerprint
    ) ?? null;

  if (!match && !params.skipFirestore && !isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      const snap = await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantExecutions')
          .where('requestFingerprint', '==', requestFingerprint)
          .limit(1)
          .get(),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_execution_fingerprint_query'
      );
      if (!snap.empty) {
        const found = snap.docs[0].data() as AssistantExecutionRecord;
        if (found && found.uid === uid) {
          match = found;
        }
      }
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to check execution fingerprint', err);
      }
    }
  }

  const deduplicatedFromExisting = Boolean(match);
  const id = match?.id ?? `aexec_${now}_${crypto.randomBytes(5).toString('hex')}`;
  const record: AssistantExecutionRecord = {
    id,
    uid,
    conversationId,
    turnId: params.turnId,
    requestFingerprint,
    requestedPrompt: redactSensitiveText(params.requestedPrompt, 500),
    status: params.status,
    summary: redactSensitiveText(params.summary, 600),
    stages: params.stages.slice(-24),
    breakdown: params.breakdown,
    requirements: params.requirements.slice(0, 10),
    outcome: params.outcome,
    occurrenceCount: (match?.occurrenceCount ?? 0) + 1,
    createdAtMs: match?.createdAtMs ?? now,
    updatedAtMs: now,
    lastCheckedAtMs: now,
  };

  userMap.set(id, record);
  if (userMap.size > MAX_EXECUTIONS_PER_USER) {
    const oldest = Array.from(userMap.values()).sort(
      (a, b) => a.updatedAtMs - b.updatedAtMs
    )[0];
    if (oldest) userMap.delete(oldest.id);
  }

  if (!params.skipFirestore && !isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantExecutions')
          .doc(id)
          .set({
            ...record,
            updatedAt: FieldValue.serverTimestamp(),
            ...(match ? {} : { createdAt: FieldValue.serverTimestamp() }),
          }),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_execution_write'
      );
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to persist assistant execution', err);
      }
    }
  }

  return { record, deduplicatedFromExisting };
}

export async function listAssistantConversations(
  uid: string,
  limit = 25
): Promise<AssistantConversationSummary[]> {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const buffered = Array.from(getUserConversationMap(uid).values())
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, safeLimit);

  const merged = new Map<string, AssistantConversationSummary>();
  for (const item of buffered) {
    merged.set(item.id, {
      id: item.id,
      title: item.title,
      messageCount: item.messageCount,
      lastTurnId: item.lastTurnId,
      lastPreview: item.lastPreview,
      createdAtMs: item.createdAtMs,
      updatedAtMs: item.updatedAtMs,
    });
  }

  if (!isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      const snap = await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantConversations')
          .orderBy('updatedAtMs', 'desc')
          .limit(safeLimit)
          .get(),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_conversations_list'
      );
      for (const docSnap of snap.docs) {
        const data = docSnap.data() as AssistantConversationRecord;
        if (!data || data.uid !== uid) continue;
        merged.set(data.id, {
          id: data.id,
          title: data.title,
          messageCount: data.messageCount,
          lastTurnId: data.lastTurnId,
          lastPreview: data.lastPreview,
          createdAtMs: data.createdAtMs,
          updatedAtMs: data.updatedAtMs,
        });
      }
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to list conversations', err);
      }
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, safeLimit);
}

export async function getAssistantConversation(
  uid: string,
  conversationId: string
): Promise<AssistantConversationRecord | null> {
  const safeId = sanitizeId(conversationId, 'conv');
  const buffered = getUserConversationMap(uid).get(safeId);
  if (buffered && buffered.uid === uid) return buffered;

  if (!isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      const snap = await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantConversations')
          .doc(safeId)
          .get(),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_conversation_get'
      );
      if (snap.exists) {
        const data = snap.data() as AssistantConversationRecord;
        if (data && data.uid === uid) {
          getUserConversationMap(uid).set(safeId, data);
          return data;
        }
      }
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to get conversation', err);
      }
    }
  }

  return null;
}

export async function listAssistantExecutions(
  uid: string,
  options?: { conversationId?: string; limit?: number }
): Promise<AssistantExecutionRecord[]> {
  const safeLimit = Math.max(1, Math.min(80, Math.floor(options?.limit ?? 30)));
  const convFilter = options?.conversationId?.trim();
  const merged = new Map<string, AssistantExecutionRecord>();

  for (const item of getUserExecutionMap(uid).values()) {
    if (convFilter && item.conversationId !== convFilter) continue;
    merged.set(item.id, item);
  }

  if (!isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      const base = db
        .collection('users')
        .doc(uid)
        .collection('assistantExecutions');
      const query = convFilter
        ? base
            .where('conversationId', '==', convFilter)
            .orderBy('updatedAtMs', 'desc')
            .limit(safeLimit)
        : base.orderBy('updatedAtMs', 'desc').limit(safeLimit);
      const snap = await withFirestoreTimeout(
        query.get(),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_executions_list'
      );
      for (const docSnap of snap.docs) {
        const data = docSnap.data() as AssistantExecutionRecord;
        if (!data || data.uid !== uid) continue;
        merged.set(data.id, data);
      }
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to list assistant executions', err);
      }
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, safeLimit);
}

export async function deleteAssistantConversation(
  uid: string,
  conversationId: string
): Promise<void> {
  const safeId = sanitizeId(conversationId, 'conv');
  getUserConversationMap(uid).delete(safeId);

  if (!isAdminFirestoreQuotaCooldownActive()) {
    try {
      const db = getAdminFirestore();
      await withFirestoreTimeout(
        db
          .collection('users')
          .doc(uid)
          .collection('assistantConversations')
          .doc(safeId)
          .delete(),
        HISTORY_FIRESTORE_TIMEOUT_MS,
        'assistant_conversation_delete'
      );
    } catch (err) {
      if (isAdminFirestoreQuotaError(err)) markAdminFirestoreQuotaExceeded();
      else if (
        !isAdminFirestoreCredentialError(err) &&
        !isAdminFirestorePermissionError(err)
      ) {
        safeLogWarn('assistant_history', 'Failed to delete conversation', err);
      }
    }
  }
}

export function resetAssistantHistoryBuffersForTests(): void {
  globalThis.__flowpilotAssistantConversations?.clear();
  globalThis.__flowpilotAssistantExecutions?.clear();
}
