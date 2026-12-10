import crypto from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';

export type AttachmentLedgerStatus = 'uploaded' | 'failed';

export interface ProcessedEmailAttachmentDoc {
  uid: string;
  keyHash: string;
  keyKind: 'message_attachment' | 'content_sha256';
  workflowId: string;
  executionId: string;
  messageId: string;
  attachmentId: string;
  filename: string;
  fileType: string;
  mimeType: string;
  sha256?: string;
  sender?: string;
  senderEmail?: string;
  driveFileId?: string;
  driveFolderId?: string;
  folderName?: string;
  folderPath?: string;
  folderResolution?: 'reused' | 'created';
  webViewLink?: string;
  status: AttachmentLedgerStatus;
  errorDetail?: string;
  processedAtMs: number;
}

export function hashAttachmentLedgerKey(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function buildAttachmentMessageLedgerKey(
  uid: string,
  workflowId: string,
  messageId: string,
  attachmentId: string
): string {
  return hashAttachmentLedgerKey(
    `msgatt:${uid}:${workflowId}:${messageId}:${attachmentId}`
  );
}

export function buildAttachmentShaLedgerKey(
  uid: string,
  workflowId: string,
  sha256: string
): string {
  return hashAttachmentLedgerKey(`sha:${uid}:${workflowId}:${sha256}`);
}

/**
 * Checks whether specific (messageId, attachmentId) pairs have already been processed
 * for this workflow in a single batched `db.getAll` pass.
 */
export async function checkProcessedAttachmentsByMessage(
  db: Firestore,
  params: {
    uid: string;
    workflowId: string;
    pairs: Array<{ messageId: string; attachmentId: string }>;
  }
): Promise<Map<string, ProcessedEmailAttachmentDoc>> {
  const result = new Map<string, ProcessedEmailAttachmentDoc>();
  const uniquePairs: Array<{ key: string; messageId: string; attachmentId: string }> = [];
  const seen = new Set<string>();

  for (const pair of params.pairs) {
    if (!pair.messageId || !pair.attachmentId) continue;
    const composite = `${pair.messageId}::${pair.attachmentId}`;
    if (seen.has(composite)) continue;
    seen.add(composite);
    uniquePairs.push({
      key: composite,
      messageId: pair.messageId,
      attachmentId: pair.attachmentId,
    });
  }

  if (uniquePairs.length === 0) return result;

  const colRef = db
    .collection('users')
    .doc(params.uid)
    .collection('processedEmailAttachments');

  for (let i = 0; i < uniquePairs.length; i += 30) {
    const chunk = uniquePairs.slice(i, i + 30);
    const refs = chunk.map((item) =>
      colRef.doc(
        buildAttachmentMessageLedgerKey(
          params.uid,
          params.workflowId,
          item.messageId,
          item.attachmentId
        )
      )
    );
    const snaps = await db.getAll(...refs);
    snaps.forEach((snap, idx) => {
      if (!snap.exists) return;
      const data = snap.data() as ProcessedEmailAttachmentDoc;
      if (data && (data.status === 'uploaded' || data.status === 'failed')) {
        result.set(chunk[idx].key, data);
      }
    });
  }

  return result;
}

/**
 * Checks whether identical file bytes (SHA-256) were already filed by this workflow
 * under a previous email or attachment, surviving deleted visible Activity logs.
 */
export async function checkProcessedAttachmentBySha256(
  db: Firestore,
  params: {
    uid: string;
    workflowId: string;
    sha256: string;
  }
): Promise<ProcessedEmailAttachmentDoc | null> {
  if (!params.sha256) return null;
  const docId = buildAttachmentShaLedgerKey(
    params.uid,
    params.workflowId,
    params.sha256
  );
  const snap = await db
    .collection('users')
    .doc(params.uid)
    .collection('processedEmailAttachments')
    .doc(docId)
    .get();
  if (!snap.exists) return null;
  const data = snap.data() as ProcessedEmailAttachmentDoc;
  return data.status === 'uploaded' ? data : null;
}

/**
 * Persists a single processed attachment state immediately to Firestore so retries
 * never re-upload already-succeeded attachments or recreate folders, and survives
 * even if visible `/activity` or `/executions` logs are deleted.
 */
export async function recordProcessedEmailAttachment(
  db: Firestore,
  params: {
    uid: string;
    workflowId: string;
    executionId: string;
    messageId: string;
    attachmentId: string;
    filename: string;
    fileType: string;
    mimeType: string;
    sha256?: string;
    sender?: string;
    senderEmail?: string;
    driveFileId?: string;
    driveFolderId?: string;
    folderName?: string;
    folderPath?: string;
    folderResolution?: 'reused' | 'created';
    webViewLink?: string;
    status: AttachmentLedgerStatus;
    errorDetail?: string;
  }
): Promise<void> {
  const nowMs = Date.now();
  const colRef = db
    .collection('users')
    .doc(params.uid)
    .collection('processedEmailAttachments');

  const msgKeyHash = buildAttachmentMessageLedgerKey(
    params.uid,
    params.workflowId,
    params.messageId,
    params.attachmentId
  );

  const basePayload: ProcessedEmailAttachmentDoc = {
    uid: params.uid,
    keyHash: msgKeyHash,
    keyKind: 'message_attachment',
    workflowId: params.workflowId,
    executionId: params.executionId,
    messageId: params.messageId,
    attachmentId: params.attachmentId,
    filename: params.filename.slice(0, 200),
    fileType: params.fileType.slice(0, 80),
    mimeType: params.mimeType.slice(0, 120),
    ...(params.sha256 ? { sha256: params.sha256 } : {}),
    ...(params.sender ? { sender: params.sender.slice(0, 180) } : {}),
    ...(params.senderEmail ? { senderEmail: params.senderEmail.slice(0, 180) } : {}),
    ...(params.driveFileId ? { driveFileId: params.driveFileId } : {}),
    ...(params.driveFolderId ? { driveFolderId: params.driveFolderId } : {}),
    ...(params.folderName ? { folderName: params.folderName.slice(0, 140) } : {}),
    ...(params.folderPath ? { folderPath: params.folderPath.slice(0, 260) } : {}),
    ...(params.folderResolution ? { folderResolution: params.folderResolution } : {}),
    ...(params.webViewLink ? { webViewLink: params.webViewLink.slice(0, 300) } : {}),
    status: params.status,
    ...(params.errorDetail ? { errorDetail: params.errorDetail.slice(0, 300) } : {}),
    processedAtMs: nowMs,
  };

  const batch = db.batch();
  batch.set(
    colRef.doc(msgKeyHash),
    {
      ...basePayload,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  if (params.status === 'uploaded' && params.sha256) {
    const shaKeyHash = buildAttachmentShaLedgerKey(
      params.uid,
      params.workflowId,
      params.sha256
    );
    batch.set(
      colRef.doc(shaKeyHash),
      {
        ...basePayload,
        keyHash: shaKeyHash,
        keyKind: 'content_sha256',
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  await batch.commit();
}
