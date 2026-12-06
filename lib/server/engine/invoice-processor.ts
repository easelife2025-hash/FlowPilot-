import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import {
  normalizeInvoiceDate,
  parseNumericInvoiceAmount,
} from '@/lib/automations/invoice-config';

export interface InvoiceFingerprints {
  dedupeKey: string;
  candidateIds: string[];
  primaryKeyRaw?: string;
  secondaryKeyRaw?: string;
  attachmentKeyRaw?: string;
  messageKeyRaw?: string;
}

function cleanToken(value: string | undefined): string {
  if (!value) return '';
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function hashFingerprint(raw: string): string {
  return `inv_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 28)}`;
}

/**
 * Generates deterministic, collision-resistant invoice identifiers so duplicates are
 * detected reliably even if filenames or email subjects differ.
 */
export function computeInvoiceFingerprints(
  record: Record<string, string>,
  attachmentSha256?: string
): InvoiceFingerprints {
  const vendorTok = cleanToken(record.vendor);
  const invNumTok = cleanToken(record.invoiceNumber);
  const dateNorm = normalizeInvoiceDate(record.invoiceDate || record.date);
  const amtNum = parseNumericInvoiceAmount(record.totalAmount || record.amount);
  const amtKey = amtNum !== null ? amtNum.toFixed(2) : '';

  const candidateRaw: string[] = [];

  let primaryKeyRaw: string | undefined;
  if (vendorTok && invNumTok) {
    primaryKeyRaw = `v_inv:${vendorTok}:${invNumTok}`;
    candidateRaw.push(primaryKeyRaw);
  } else if (invNumTok && invNumTok.length >= 4) {
    primaryKeyRaw = `inv:${invNumTok}`;
    candidateRaw.push(primaryKeyRaw);
  }

  let secondaryKeyRaw: string | undefined;
  if (vendorTok && dateNorm && amtKey) {
    secondaryKeyRaw = `v_dt_amt:${vendorTok}:${dateNorm}:${amtKey}`;
    candidateRaw.push(secondaryKeyRaw);
  }

  let attachmentKeyRaw: string | undefined;
  const sha = (attachmentSha256 || record.attachmentSha256 || '').trim().toLowerCase();
  if (sha) {
    attachmentKeyRaw = `pdf_sha256:${sha}`;
    candidateRaw.push(attachmentKeyRaw);
  }

  const msgId = (record.messageId || '').trim();
  let messageKeyRaw: string | undefined;
  if (msgId) {
    messageKeyRaw = `gmail_msg:${msgId}`;
    candidateRaw.push(messageKeyRaw);
  }

  const dedupeKey =
    primaryKeyRaw || secondaryKeyRaw || attachmentKeyRaw || messageKeyRaw || `rec:${crypto.randomUUID()}`;

  const candidateIds = Array.from(new Set(candidateRaw.map(hashFingerprint)));

  return {
    dedupeKey,
    candidateIds,
    primaryKeyRaw,
    secondaryKeyRaw,
    attachmentKeyRaw,
    messageKeyRaw,
  };
}

export interface ProcessedInvoiceMatch {
  matched: boolean;
  fingerprintId?: string;
  dedupeKey?: string;
  invoiceNumber?: string;
  vendor?: string;
  processedAtMs?: number;
}

export async function checkProcessedInvoicesLedger(
  uid: string,
  candidateIds: string[]
): Promise<ProcessedInvoiceMatch> {
  if (!uid || candidateIds.length === 0) {
    return { matched: false };
  }

  const db = getAdminFirestore();
  const refs = candidateIds
    .slice(0, 10)
    .map((id) =>
      db.collection('users').doc(uid).collection('processedInvoices').doc(id)
    );

  const snaps = await db.getAll(...refs);
  for (const snap of snaps) {
    if (!snap.exists) continue;
    const data = (snap.data() || {}) as {
      dedupeKey?: string;
      invoiceNumber?: string;
      vendor?: string;
      processedAtMs?: number;
    };
    return {
      matched: true,
      fingerprintId: snap.id,
      dedupeKey: data.dedupeKey,
      invoiceNumber: data.invoiceNumber,
      vendor: data.vendor,
      processedAtMs: data.processedAtMs,
    };
  }

  return { matched: false };
}

export async function recordProcessedInvoiceFingerprints(params: {
  uid: string;
  workflowId: string;
  executionId: string;
  record: Record<string, string>;
  candidateIds: string[];
  dedupeKey: string;
  driveFileId?: string;
  driveFileName?: string;
  spreadsheetId?: string;
  spreadsheetTitle?: string;
}): Promise<void> {
  if (!params.uid || params.candidateIds.length === 0) return;
  const db = getAdminFirestore();
  const batch = db.batch();
  const nowMs = Date.now();

  for (const fpId of params.candidateIds.slice(0, 10)) {
    const ref = db
      .collection('users')
      .doc(params.uid)
      .collection('processedInvoices')
      .doc(fpId);
    batch.set(
      ref,
      {
        uid: params.uid,
        fingerprintId: fpId,
        dedupeKey: params.dedupeKey,
        workflowId: params.workflowId,
        executionId: params.executionId,
        messageId: params.record.messageId || '',
        vendor: params.record.vendor || '',
        invoiceNumber: params.record.invoiceNumber || '',
        invoiceDate: params.record.date || '',
        currency: params.record.currency || '',
        totalAmount: params.record.totalAmount || '',
        driveFileId: params.driveFileId || '',
        driveFileName: params.driveFileName || '',
        spreadsheetId: params.spreadsheetId || '',
        spreadsheetTitle: params.spreadsheetTitle || '',
        processedAtMs: nowMs,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  await batch.commit();
}

export interface SheetDuplicateIndex {
  rowKeys: Set<string>;
  vendorInvoicePairs: Set<string>;
  invoiceNumbers: Set<string>;
  vendorDateAmounts: Set<string>;
  messageIds: Set<string>;
}

function findColumnIndex(headers: string[], candidates: string[]): number {
  const lowerHeaders = headers.map((h) => h.trim().toLowerCase());
  for (const cand of candidates) {
    const idx = lowerHeaders.findIndex((h) => h === cand || h.includes(cand));
    if (idx >= 0) return idx;
  }
  return -1;
}

export function buildSheetDuplicateIndex(rows: string[][]): SheetDuplicateIndex {
  const rowKeys = new Set<string>();
  const vendorInvoicePairs = new Set<string>();
  const invoiceNumbers = new Set<string>();
  const vendorDateAmounts = new Set<string>();
  const messageIds = new Set<string>();

  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      rowKeys,
      vendorInvoicePairs,
      invoiceNumbers,
      vendorDateAmounts,
      messageIds,
    };
  }

  const header = rows[0] ?? [];
  const keyIdx = findColumnIndex(header, ['invoice key', 'flowpilot row key', 'row key', 'key']);
  const invIdx = findColumnIndex(header, ['invoice number', 'invoice #', 'invoice id']);
  const vendorIdx = findColumnIndex(header, ['vendor', 'supplier', 'sender', 'source / sender']);
  const dateIdx = findColumnIndex(header, ['invoice date', 'date']);
  const amtIdx = findColumnIndex(header, ['total amount', 'amount']);
  const msgIdx = findColumnIndex(header, ['gmail message id', 'message id']);

  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r];
    if (!Array.isArray(row) || row.length === 0) continue;

    const col0 = row[keyIdx >= 0 ? keyIdx : 0]?.trim();
    if (col0) rowKeys.add(col0.toLowerCase());

    const invVal = invIdx >= 0 ? cleanToken(row[invIdx]) : '';
    const vendVal = vendorIdx >= 0 ? cleanToken(row[vendorIdx]) : '';
    const dateVal = dateIdx >= 0 ? normalizeInvoiceDate(row[dateIdx]) : '';
    const amtVal = amtIdx >= 0 ? parseNumericInvoiceAmount(row[amtIdx]) : null;
    const msgVal = msgIdx >= 0 ? row[msgIdx]?.trim() : '';

    if (invVal) invoiceNumbers.add(invVal);
    if (vendVal && invVal) vendorInvoicePairs.add(`${vendVal}:${invVal}`);
    if (vendVal && dateVal && amtVal !== null) {
      vendorDateAmounts.add(`${vendVal}:${dateVal}:${amtVal.toFixed(2)}`);
    }
    if (msgVal) messageIds.add(msgVal);
  }

  return {
    rowKeys,
    vendorInvoicePairs,
    invoiceNumbers,
    vendorDateAmounts,
    messageIds,
  };
}

export function isInvoiceRowInSheet(
  record: Record<string, string>,
  dedupeKey: string,
  rowKey: string,
  index: SheetDuplicateIndex,
  duplicateCheckByRaw?: unknown
): { isDuplicate: boolean; reason?: string } {
  const mode =
    typeof duplicateCheckByRaw === 'string'
      ? duplicateCheckByRaw.trim().toLowerCase()
      : 'vendor_invoice_and_hash';

  if (index.rowKeys.has(rowKey.trim().toLowerCase())) {
    return { isDuplicate: true, reason: `Row key "${rowKey}" already exists in spreadsheet.` };
  }
  if (index.rowKeys.has(dedupeKey.trim().toLowerCase())) {
    return { isDuplicate: true, reason: `Invoice key "${dedupeKey}" already exists in spreadsheet.` };
  }

  const vendorTok = cleanToken(record.vendor);
  const invTok = cleanToken(record.invoiceNumber);
  const dateNorm = normalizeInvoiceDate(record.invoiceDate || record.date);
  const amtNum = parseNumericInvoiceAmount(record.totalAmount || record.amount);

  if (mode === 'message_id' || mode === 'messageid') {
    if (record.messageId && index.messageIds.has(record.messageId.trim())) {
      return { isDuplicate: true, reason: `Gmail message ${record.messageId} already recorded in spreadsheet.` };
    }
  }

  if (invTok && vendorTok && index.vendorInvoicePairs.has(`${vendorTok}:${invTok}`)) {
    return {
      isDuplicate: true,
      reason: `Invoice ${record.invoiceNumber} from ${record.vendor} already recorded in spreadsheet.`,
    };
  }

  if (
    (mode === 'invoice_number' || mode === 'invoicenumber') &&
    invTok &&
    index.invoiceNumbers.has(invTok)
  ) {
    return {
      isDuplicate: true,
      reason: `Invoice number ${record.invoiceNumber} already recorded in spreadsheet.`,
    };
  }

  if (vendorTok && dateNorm && amtNum !== null) {
    const combo = `${vendorTok}:${dateNorm}:${amtNum.toFixed(2)}`;
    if (index.vendorDateAmounts.has(combo)) {
      return {
        isDuplicate: true,
        reason: `Matching invoice from ${record.vendor} on ${dateNorm} (${record.formattedAmount || record.amount}) already exists in spreadsheet.`,
      };
    }
  }

  if (record.messageId && index.messageIds.has(record.messageId.trim())) {
    return {
      isDuplicate: true,
      reason: `Gmail message ${record.messageId} already recorded in spreadsheet.`,
    };
  }

  return { isDuplicate: false };
}
