export const DEFAULT_INVOICE_FIELDS = [
  'vendor',
  'invoiceNumber',
  'date',
  'dueDate',
  'currency',
  'totalAmount',
] as const;

export const DEFAULT_INVOICE_SHEET_COLUMNS = [
  'Invoice Key',
  'Invoice Number',
  'Vendor',
  'Category',
  'Invoice Date',
  'Due Date',
  'Currency',
  'Total Amount',
  'Status',
  'PDF File',
  'Drive Link',
  'Gmail Message ID',
  'Processed At',
] as const;

export const DEFAULT_INVOICE_FILENAME_TEMPLATE = '{vendor}_{invoiceNumber}_{date}.pdf';

const UNCLEAR_PLACEHOLDERS = new Set([
  '',
  'unknown',
  'unclear',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'tbd',
  'to be confirmed',
  'not found',
  'not specified',
  'missing',
  '-',
  '--',
  '?',
]);

const FIELD_HUMAN_LABELS: Record<string, string> = {
  invoiceNumber: 'invoice number',
  vendor: 'vendor',
  date: 'invoice date',
  dueDate: 'due date',
  currency: 'currency',
  totalAmount: 'total amount',
  amount: 'total amount',
};

export function formatInvoiceFieldLabel(field: string): string {
  const clean = field.trim();
  return FIELD_HUMAN_LABELS[clean] || clean;
}

export function isUnclearPlaceholderValue(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const cleaned = value.trim().toLowerCase();
  if (!cleaned || UNCLEAR_PLACEHOLDERS.has(cleaned)) return true;
  if (/^\[?(unclear|unknown|missing|needs review|n\/a)\]?$/i.test(cleaned)) {
    return true;
  }
  return false;
}

export interface NormalizedCurrency {
  code: string;
  symbol: string;
}

export function normalizeCurrencyCodeAndSymbol(
  rawCurrency?: string,
  rawAmountText?: string
): NormalizedCurrency {
  const combined = `${rawCurrency ?? ''} ${rawAmountText ?? ''}`.trim();
  const upper = combined.toUpperCase();

  if (combined.includes('₹') || /\bINR\b|\bRS\.?\b|RUPEE/i.test(upper)) {
    return { code: 'INR', symbol: '₹' };
  }
  if (combined.includes('€') || /\bEUR\b|EURO/i.test(upper)) {
    return { code: 'EUR', symbol: '€' };
  }
  if (combined.includes('£') || /\bGBP\b|POUND/i.test(upper)) {
    return { code: 'GBP', symbol: '£' };
  }
  if (combined.includes('¥') || /\bJPY\b|YEN/i.test(upper)) {
    return { code: 'JPY', symbol: '¥' };
  }
  if (/\bAUD\b|A\$/i.test(upper)) {
    return { code: 'AUD', symbol: 'A$' };
  }
  if (/\bCAD\b|C\$/i.test(upper)) {
    return { code: 'CAD', symbol: 'C$' };
  }
  if (/\bSGD\b|S\$/i.test(upper)) {
    return { code: 'SGD', symbol: 'S$' };
  }
  if (/\bAED\b|DH?S/i.test(upper)) {
    return { code: 'AED', symbol: 'AED ' };
  }
  if (combined.includes('$') || /\bUSD\b|US\$/i.test(upper)) {
    return { code: 'USD', symbol: '$' };
  }

  return { code: '', symbol: '' };
}

export function parseNumericInvoiceAmount(raw: string | undefined): number | null {
  if (!raw || isUnclearPlaceholderValue(raw)) return null;
  // Remove currency symbols/words, keep digits, dots, commas, and leading minus
  const candidate = raw.trim();
  const numMatch = candidate.match(/-?\d[\d,]*(?:\.\d{1,4})?/);
  if (!numMatch) return null;
  const cleaned = numMatch[0].replace(/,/g, '');
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

export function formatInvoiceAmountDisplay(
  currencyCodeOrSymbol: string | undefined,
  numericAmount: number | null,
  rawFallback?: string
): string {
  if (numericAmount === null || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    return '';
  }

  const { code, symbol } = normalizeCurrencyCodeAndSymbol(
    currencyCodeOrSymbol,
    rawFallback
  );
  const hasFraction = Math.abs(numericAmount - Math.round(numericAmount)) > 0.004;
  const locale = code === 'INR' ? 'en-IN' : 'en-US';
  const formattedDigits = new Intl.NumberFormat(locale, {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(numericAmount);

  if (symbol) {
    return `${symbol}${formattedDigits}`;
  }
  if (code) {
    return `${code} ${formattedDigits}`;
  }
  return formattedDigits;
}

export function normalizeInvoiceDate(raw: string | undefined): string {
  if (!raw || isUnclearPlaceholderValue(raw)) return '';
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // Handle DD/MM/YYYY or DD-MM-YYYY cleanly when unambiguous (day > 12 or slash/dash format)
  const dmy = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const first = Number.parseInt(dmy[1], 10);
    const second = Number.parseInt(dmy[2], 10);
    const year = Number.parseInt(dmy[3], 10);
    // If first > 12 it must be DD/MM/YYYY
    if (first > 12 && first <= 31 && second >= 1 && second <= 12) {
      return `${year}-${String(second).padStart(2, '0')}-${String(first).padStart(2, '0')}`;
    }
    // Otherwise let Date.parse or default MM/DD if second > 12
    if (second > 12 && second <= 31 && first >= 1 && first <= 12) {
      return `${year}-${String(first).padStart(2, '0')}-${String(second).padStart(2, '0')}`;
    }
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const d = new Date(parsedMs);
    const yyyy = d.getUTCFullYear();
    if (yyyy >= 2000 && yyyy <= 2100) {
      return d.toISOString().slice(0, 10);
    }
  }

  return trimmed.slice(0, 40);
}

export function parseConfiguredFieldList(
  raw: unknown,
  fallback: readonly string[] = DEFAULT_INVOICE_FIELDS
): string[] {
  if (Array.isArray(raw)) {
    const cleaned = raw
      .map((item) => String(item).trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : [...fallback];
  }
  if (typeof raw === 'string' && raw.trim()) {
    const tokens = raw
      .split(/[,|;\n]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length > 0) {
      return tokens.map((tok) => {
        const lower = tok.toLowerCase().replace(/[\s_-]+/g, '');
        if (lower === 'invoicenumber' || lower === 'invoice#' || lower === 'invoiceno' || lower === 'invoiceid') {
          return 'invoiceNumber';
        }
        if (lower === 'vendor' || lower === 'vendorname' || lower === 'supplier' || lower === 'company') {
          return 'vendor';
        }
        if (lower === 'date' || lower === 'invoicedate' || lower === 'billingdate') {
          return 'date';
        }
        if (lower === 'duedate' || lower === 'paymentdue') {
          return 'dueDate';
        }
        if (lower === 'currency') {
          return 'currency';
        }
        if (lower === 'totalamount' || lower === 'amount' || lower === 'total') {
          return 'totalAmount';
        }
        return tok;
      });
    }
  }
  return [...fallback];
}

export interface InvoiceValidationResult {
  normalizedRecord: Record<string, string>;
  validationStatus: 'valid' | 'unclear' | 'non_invoice';
  unclearFields: string[];
  validationReason: string;
}

/**
 * Validates extracted invoice fields without ever inventing or guessing missing data.
 */
export function validateExtractedInvoice(
  rawRecord: Record<string, string>,
  options?: {
    requiredFields?: unknown;
    invoiceOnly?: boolean;
  }
): InvoiceValidationResult {
  const rec: Record<string, string> = { ...rawRecord };

  const isInvoice = rec.isInvoice !== 'no';
  const vendor = isUnclearPlaceholderValue(rec.vendor) ? '' : rec.vendor.trim();
  const invoiceNumber = isUnclearPlaceholderValue(rec.invoiceNumber)
    ? ''
    : rec.invoiceNumber.trim();
  const date = normalizeInvoiceDate(rec.invoiceDate || rec.date);
  const dueDate = normalizeInvoiceDate(rec.dueDate);

  const rawAmountText = rec.totalAmount || rec.amount || '';
  const numericAmount = parseNumericInvoiceAmount(rawAmountText);
  const { code: currencyCode, symbol: currencySymbol } =
    normalizeCurrencyCodeAndSymbol(rec.currency, rawAmountText);

  const formattedAmount =
    numericAmount !== null
      ? formatInvoiceAmountDisplay(
          currencyCode || currencySymbol,
          numericAmount,
          rawAmountText
        )
      : '';

  const requiredFields = parseConfiguredFieldList(
    options?.requiredFields,
    DEFAULT_INVOICE_FIELDS
  );

  const unclearFields: string[] = [];
  for (const field of requiredFields) {
    if (field === 'vendor' && !vendor) unclearFields.push('vendor');
    else if (field === 'invoiceNumber' && !invoiceNumber) {
      unclearFields.push('invoiceNumber');
    } else if (field === 'date' && !date) unclearFields.push('date');
    else if (field === 'dueDate' && !dueDate) unclearFields.push('dueDate');
    else if (field === 'currency' && !currencyCode) {
      unclearFields.push('currency');
    } else if (
      (field === 'totalAmount' || field === 'amount') &&
      numericAmount === null
    ) {
      unclearFields.push('totalAmount');
    }
  }

  // Also honor low confidence flagged directly by extractor when required fields are questionable
  if (
    rec.confidence === 'low' &&
    unclearFields.length === 0 &&
    options?.invoiceOnly !== false
  ) {
    unclearFields.push('confidence');
  }

  const dedupedUnclear = Array.from(new Set(unclearFields));

  const validationStatus: InvoiceValidationResult['validationStatus'] = !isInvoice
    ? 'non_invoice'
    : dedupedUnclear.length > 0
      ? 'unclear'
      : 'valid';

  const validationReason =
    validationStatus === 'non_invoice'
      ? 'Message does not appear to be an invoice or billing document.'
      : validationStatus === 'unclear'
        ? `Unclear or missing required field(s): ${dedupedUnclear
            .map(formatInvoiceFieldLabel)
            .join(', ')}.`
        : 'All required invoice fields verified.';

  const normalizedRecord: Record<string, string> = {
    ...rec,
    vendor,
    invoiceNumber,
    date,
    invoiceDate: date,
    dueDate,
    currency: currencyCode,
    currencySymbol,
    totalAmount: numericAmount !== null ? String(numericAmount) : '',
    amount: formattedAmount || rawAmountText.trim(),
    formattedAmount,
    unclearFields: dedupedUnclear.join(', '),
    validationStatus,
    validationReason,
  };

  return {
    normalizedRecord,
    validationStatus,
    unclearFields: dedupedUnclear,
    validationReason,
  };
}

function sanitizeFilenameSegment(value: string, fallback = ''): string {
  const cleaned = value
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

export function formatInvoiceDriveFilename(
  templateRaw: unknown,
  record: Record<string, string> | undefined,
  originalFilename: string
): string {
  const origClean = originalFilename.trim() || 'invoice.pdf';
  const dotIdx = origClean.lastIndexOf('.');
  const origBase = dotIdx > 0 ? origClean.slice(0, dotIdx) : origClean;
  const origExt = dotIdx > 0 ? origClean.slice(dotIdx) : '.pdf';

  if (typeof templateRaw !== 'string' || !templateRaw.trim()) {
    return origClean;
  }

  let out = templateRaw.trim();
  const vendorSeg = sanitizeFilenameSegment(record?.vendor || '', 'Vendor');
  const invSeg = sanitizeFilenameSegment(record?.invoiceNumber || '', 'Invoice');
  const dateSeg = sanitizeFilenameSegment(record?.date || '', new Date().toISOString().slice(0, 10));
  const dueSeg = sanitizeFilenameSegment(record?.dueDate || '', dateSeg);
  const currSeg = sanitizeFilenameSegment(record?.currency || '', '');
  const amtSeg = sanitizeFilenameSegment(
    record?.totalAmount || record?.amount || '',
    ''
  );

  out = out
    .replace(/\{vendor\}/gi, vendorSeg)
    .replace(/\{invoiceNumber\}|\{invoice_number\}|\{invoiceId\}/gi, invSeg)
    .replace(/\{date\}|\{invoiceDate\}/gi, dateSeg)
    .replace(/\{dueDate\}|\{due_date\}/gi, dueSeg)
    .replace(/\{currency\}/gi, currSeg)
    .replace(/\{amount\}|\{totalAmount\}/gi, amtSeg)
    .replace(/\{original\}|\{originalName\}/gi, sanitizeFilenameSegment(origBase, 'document'));

  out = out
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .replace(/__+/g, '_')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (!out) return origClean;
  if (!/\.[a-z0-9]{2,5}$/i.test(out)) {
    out = `${out}${origExt}`;
  }
  return out.slice(0, 140);
}

export interface InvoiceNarrativeInput {
  workflowName: string;
  isInvoiceWorkflow: boolean;
  finalStatus: 'succeeded' | 'awaiting_approval' | 'failed' | 'queued' | 'skipped';
  records: Record<string, string>[];
  savedPdfCount: number;
  rowsAddedCount: number;
  duplicatesSkippedCount: number;
  unclearCount: number;
  sentReplyCount?: number;
  classifiedSummary?: string;
  spreadsheetTitle?: string;
  failedStepLabel?: string;
  errorMessage?: string;
  hasPreservedCheckpoint?: boolean;
}

/**
 * Produces human-readable completion messages such as:
 * "Invoice from ABC Company received → PDF saved → ₹12,500 extracted → Expenses spreadsheet updated."
 */
export function formatInvoiceExecutionNarrative(
  input: InvoiceNarrativeInput
): string | null {
  if (!input.isInvoiceWorkflow) return null;

  const sheetName = input.spreadsheetTitle?.trim() || 'Expenses spreadsheet';
  const sheetPhrase = sheetName.toLowerCase().includes('spreadsheet')
    ? sheetName
    : `${sheetName} spreadsheet`;

  const activeRecords = input.records.filter((r) => r.isInvoice !== 'no');
  const firstActive = activeRecords[0];
  const vendor = firstActive?.vendor?.trim() || 'Vendor';
  const invNum = firstActive?.invoiceNumber?.trim();
  const amountDisplay =
    firstActive?.formattedAmount?.trim() || firstActive?.amount?.trim() || '';

  if (input.finalStatus === 'failed' || input.finalStatus === 'queued') {
    const parts: string[] = [];
    if (activeRecords.length > 0) {
      parts.push(
        activeRecords.length === 1
          ? `Invoice from ${vendor} received`
          : `${activeRecords.length} invoices received`
      );
    }
    if (input.savedPdfCount > 0) {
      parts.push(
        input.savedPdfCount === 1 ? 'PDF saved' : `${input.savedPdfCount} PDFs saved`
      );
    }
    if (input.failedStepLabel) {
      parts.push(`failed at ${input.failedStepLabel}`);
    } else if (input.errorMessage) {
      parts.push(`error: ${input.errorMessage.slice(0, 90)}`);
    }
    if (input.hasPreservedCheckpoint) {
      parts.push('state saved to resume safely');
    }
    return parts.join(' → ').slice(0, 300);
  }

  if (input.finalStatus === 'awaiting_approval') {
    const unclearList = firstActive?.unclearFields
      ? firstActive.unclearFields
          .split(',')
          .map((s) => formatInvoiceFieldLabel(s.trim()))
          .filter(Boolean)
          .slice(0, 3)
          .join(', ')
      : 'details';
    if (input.unclearCount > 1) {
      return `${input.unclearCount} invoices received → unclear fields (${unclearList}) → paused for your approval before saving.`.slice(
        0,
        300
      );
    }
    return `Invoice from ${vendor} received → ${unclearList} unclear → paused for your approval before saving.`.slice(
      0,
      300
    );
  }

  if (activeRecords.length === 0) {
    return 'Checked Gmail for invoice emails → 0 new invoices matched your criteria.'.slice(
      0,
      300
    );
  }

  // All matched invoices were duplicates
  if (
    input.duplicatesSkippedCount > 0 &&
    input.rowsAddedCount === 0 &&
    input.savedPdfCount === 0
  ) {
    if (activeRecords.length === 1) {
      const label = invNum ? `Invoice ${invNum} from ${vendor}` : `Invoice from ${vendor}`;
      return `${label} already recorded → duplicate skipped (Drive & ${sheetPhrase} unchanged).`.slice(
        0,
        300
      );
    }
    return `${input.duplicatesSkippedCount} duplicate invoices already recorded → skipped without re-inserting into Drive or ${sheetPhrase}.`.slice(
      0,
      300
    );
  }

  const nonDupCount = Math.max(0, activeRecords.length - input.duplicatesSkippedCount);
  const parts: string[] = [];

  const firstCategory = firstActive?.category?.trim();
  if (nonDupCount === 1 || activeRecords.length === 1) {
    parts.push(
      firstCategory
        ? `Invoice from ${vendor} received (${firstCategory})`
        : `Invoice from ${vendor} received`
    );
  } else {
    parts.push(`${nonDupCount || activeRecords.length} invoices received`);
  }

  if (input.savedPdfCount > 0) {
    parts.push(
      input.savedPdfCount === 1 ? 'PDF saved' : `${input.savedPdfCount} PDFs saved`
    );
  }

  if ((nonDupCount === 1 || activeRecords.length === 1) && amountDisplay) {
    parts.push(`${amountDisplay} extracted`);
  } else if (nonDupCount > 1) {
    parts.push(`${nonDupCount} records extracted`);
  }

  if (input.rowsAddedCount > 0) {
    parts.push(`${sheetPhrase} updated`);
  } else if (input.duplicatesSkippedCount > 0) {
    parts.push(`${input.duplicatesSkippedCount} duplicate(s) skipped`);
  }

  if ((input.sentReplyCount ?? 0) > 0) {
    parts.push(
      input.sentReplyCount === 1
        ? 'confirmation reply sent'
        : `${input.sentReplyCount} confirmation replies sent`
    );
  }

  let sentence = `${parts.join(' → ')}.`;
  if (input.rowsAddedCount > 0 && input.duplicatesSkippedCount > 0) {
    sentence = `${parts.join(' → ')} (${input.duplicatesSkippedCount} duplicate skipped).`;
  }

  return sentence.slice(0, 300);
}
