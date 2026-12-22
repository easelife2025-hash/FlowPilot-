import crypto from 'node:crypto';

export const XLSX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const MAX_GMAIL_ATTACHMENT_BYTES = 18 * 1024 * 1024; // 18 MB raw (stays under Gmail's 25 MB MIME limit)

const SPREADSHEET_STOP_WORDS = new Set([
  'the',
  'my',
  'our',
  'your',
  'existing',
  'current',
  'sheet',
  'sheets',
  'spreadsheet',
  'spreadsheets',
  'google',
  'file',
  'files',
  'drive',
  'from',
  'to',
  'in',
  'on',
  'at',
  'by',
  'of',
  'and',
  'or',
  'for',
  'with',
  'this',
  'that',
  'send',
  'email',
  'mail',
  'gmail',
  'attach',
  'attached',
  'share',
  'forward',
  'please',
  'after',
  'sending',
  'write',
  'small',
  'short',
  'message',
  'thank',
  'thanks',
  'thanking',
  'inspect',
  'read',
  'find',
  'get',
  'open',
  'data',
  'update',
]);

/**
 * Generates a collision-resistant, step-unique idempotency header value from
 * the FULL idempotency key (never truncating a shared `assistant:${uid}:${turnId}`
 * prefix, which previously caused distinct steps in the same turn to collide).
 */
export function computeStepIdempotencyHeader(idempotencyKey: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(idempotencyKey, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `fp-${digest}`;
}

export function sanitizeMimeHeaderLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\u0000/g, '').trim();
}

export function encodeMimeHeaderWord(value: string): string {
  const clean = sanitizeMimeHeaderLine(value);
  if (!clean) return '';
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

export function sanitizeAttachmentFilename(
  rawTitle: string,
  requiredExt = '.xlsx'
): string {
  const ext = requiredExt.startsWith('.') ? requiredExt : `.${requiredExt}`;
  const cleaned = rawTitle
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, ' ')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');

  const base = cleaned || 'Spreadsheet';
  const hasExt = base.toLowerCase().endsWith(ext.toLowerCase());
  const stem = hasExt ? base.slice(0, -ext.length).trim() : base;
  const safeStem = (stem || 'Spreadsheet').slice(0, 120).trim();
  return `${safeStem}${ext}`;
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j += 1) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1] + 1,
        prev[j] + 1,
        prev[j - 1] + cost
      );
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

function tokenizeForSpreadsheetMatch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !SPREADSHEET_STOP_WORDS.has(t));
}

function tokenSimilarity(queryToken: string, candidateToken: string): number {
  if (queryToken === candidateToken) return 1;
  // Simple plural/singular stemming (e.g. expenses <-> expense, invoices <-> invoice)
  const qStem = queryToken.endsWith('s') && queryToken.length > 3 ? queryToken.slice(0, -1) : queryToken;
  const cStem =
    candidateToken.endsWith('s') && candidateToken.length > 3
      ? candidateToken.slice(0, -1)
      : candidateToken;
  if (qStem === cStem) return 0.96;

  // Prefix match for longer words (e.g. "nov" <-> "november")
  if (queryToken.length >= 3 && candidateToken.length >= 3) {
    if (candidateToken.startsWith(queryToken) || queryToken.startsWith(candidateToken)) {
      const ratio = Math.min(queryToken.length, candidateToken.length) / Math.max(queryToken.length, candidateToken.length);
      if (ratio >= 0.5) return 0.85;
    }
  }

  // Typo tolerance (e.g. "expanse" <-> "expense", "invioce" <-> "invoice")
  const maxLen = Math.max(queryToken.length, candidateToken.length);
  const dist = levenshteinDistance(queryToken, candidateToken);
  if (maxLen >= 4 && maxLen <= 6 && dist <= 1) return 0.88;
  if (maxLen >= 7 && dist <= 2) return 0.84;
  return 0;
}

/**
 * Ranks a Google Drive spreadsheet title against a user query or step hint.
 * Tolerates exact matches, plural variations, substring matches, and minor
 * spelling typos such as "expanse tracker" matching "Expense Tracker 2026".
 */
export function scoreSpreadsheetTitleMatch(
  candidateName: string,
  queryText: string
): number {
  const nameLower = candidateName.toLowerCase().trim();
  const qLower = queryText.toLowerCase().trim();
  if (!nameLower || !qLower) return 0;
  if (nameLower === qLower) return 100;
  if (nameLower.includes(qLower)) return 90;

  const qTokens = tokenizeForSpreadsheetMatch(qLower);
  const cTokens = tokenizeForSpreadsheetMatch(nameLower);
  if (qTokens.length === 0) return 0;

  // Also check if the query tokens appear directly inside a joined candidate name
  // (handles camelCase or unspaced names like "ExpenseTracker")
  const nameCompact = nameLower.replace(/[^a-z0-9]+/g, '');
  let weightedSum = 0;
  let strongMatches = 0;

  for (const qt of qTokens) {
    let best = 0;
    for (const ct of cTokens) {
      const sim = tokenSimilarity(qt, ct);
      if (sim > best) best = sim;
    }
    if (best < 0.8 && qt.length >= 4 && nameCompact.includes(qt)) {
      best = 0.8;
    }
    weightedSum += best;
    if (best >= 0.8) strongMatches += 1;
  }

  if (strongMatches === 0) return 0;

  const coverage = weightedSum / qTokens.length;
  // Bonus when candidate title tokens are tightly covered by the query too
  const precision =
    cTokens.length > 0 ? Math.min(1, strongMatches / cTokens.length) : 0;

  // High confidence when at least all/most query tokens match fuzzily
  const rawScore = coverage * 72 + precision * 15;
  return Math.min(95, Math.round(rawScore));
}

export function extractSpreadsheetSearchHint(params: {
  config?: Record<string, unknown>;
  targetName?: string;
  stepLabel?: string;
  stepDescription?: string;
  instructionSummary?: string;
}): string {
  const cfgName =
    typeof params.config?.spreadsheetName === 'string'
      ? params.config.spreadsheetName.trim()
      : '';
  if (cfgName && !/^(flowpilot automation tracker|your sheet|my sheet|spreadsheet|sheet)$/i.test(cfgName)) {
    return cfgName;
  }
  const target = params.targetName?.trim() || '';
  if (target && !/^(flowpilot automation tracker|your sheet|my sheet|spreadsheet|sheet)$/i.test(target)) {
    return target;
  }

  const combined = [params.stepLabel, params.stepDescription, params.instructionSummary]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ');

  const quoted = combined.match(/["“]([^"”]{2,80})["”]/);
  if (quoted?.[1]) return quoted[1].trim();

  const phraseMatch = combined.match(
    /(?:send|inspect|read|open|find|share|attach|get|email|from|the|my)\s+([a-z0-9][a-z0-9 &_-]{1,50}?)\s+(?:spreadsheet|google sheet|sheet)\b/i
  );
  if (phraseMatch?.[1]) {
    const cleaned = phraseMatch[1]
      .replace(/^(the|my|our|your|existing|from|to|a|an)\s+/i, '')
      .trim();
    if (cleaned.length >= 2) return cleaned;
  }

  return (params.stepLabel || params.instructionSummary || '').trim();
}

export function isThankYouFollowUpEmail(params: {
  config?: Record<string, unknown>;
  stepLabel?: string;
  stepDescription?: string;
  subject?: string;
}): boolean {
  if (params.config?.attachSpreadsheet === true) return false;
  const ownText = [params.stepLabel, params.stepDescription, params.subject]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
    .toLowerCase();

  const mentionsThanks = /\b(thank|thanks|thanking|thank[- ]you|appreciation|grateful|gratitude)\b/.test(
    ownText
  );
  const mentionsAttachFile = /\b(attach|attached|attachment|spreadsheet|workbook|xlsx|csv|excel)\b/.test(
    ownText
  );
  return mentionsThanks && !mentionsAttachFile;
}

export function shouldAttachSpreadsheetToEmail(params: {
  config?: Record<string, unknown>;
  stepLabel?: string;
  stepDescription?: string;
  subject?: string;
  instructionSummary?: string;
  hasLoadedSpreadsheet?: boolean;
}): boolean {
  if (params.config?.attachSpreadsheet === false) return false;
  if (params.config?.attachSpreadsheet === true) return true;

  // Never attach a spreadsheet to a standalone follow-up thanking email!
  if (isThankYouFollowUpEmail(params)) return false;

  const ownText = [params.stepLabel, params.stepDescription, params.subject]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
    .toLowerCase();
  const promptText = (params.instructionSummary || '').toLowerCase();

  const ownMentionsSheet = /\b(spreadsheet|google\s+sheet|sheet|workbook|tracker|xlsx|csv|excel)\b/.test(
    ownText
  );
  if (ownMentionsSheet) {
    return true;
  }

  // Fallback for older plans/approvals where step label omitted "spreadsheet"
  const promptAsksToSendSheet =
    /\b(send|email|mail|attach|share|forward)\b/.test(promptText) &&
    /\b(spreadsheet|google\s+sheet|sheet|workbook|tracker|xlsx|excel)\b/.test(promptText);
  return Boolean(promptAsksToSendSheet && params.hasLoadedSpreadsheet);
}

const PLACEHOLDER_NAME_RE =
  /^(|\[.*\]|<.*>|your\s+name|sender\s+name|name|user|unknown|n\/a|none|null|undefined)$/i;

export function resolveRealSenderDisplayName(params: {
  senderDisplayName?: string;
}): string {
  const raw = params.senderDisplayName
    ? sanitizeMimeHeaderLine(params.senderDisplayName)
    : '';
  if (!raw || PLACEHOLDER_NAME_RE.test(raw)) return '';
  if (raw.includes('@')) return '';
  return raw.slice(0, 80);
}

const FP_KEY_LINE_OR_INLINE_RE = /\[FP-Key:[^\]]{1,80}\]/gi;
const SENDER_PLACEHOLDER_RE =
  /\[(?:Your Name|Sender Name|Full Name|My Name|User Name|Your Signature|Signature|Name)\]|<(?:Your Name|Sender Name|Name)>/gi;
const SIGNOFF_LINE_RE =
  /^(best regards|warm regards|kind regards|regards|sincerely|yours truly|yours sincerely|thanks\s*(?:&|and)\s*regards|with appreciation|cheers|many thanks|thanks|thank you)[,!]?\s*$/i;

/**
 * Cleans an outbound email body so it:
 * 1. Never leaks internal `[FP-Key:...]` idempotency markers into visible mail.
 * 2. Replaces placeholder tokens like `[Your Name]` with the user's real name.
 * 3. Appends the authenticated user's real display name after a trailing blank
 *    sign-off like `Best regards,` (without modifying exact literal replies).
 */
export function normalizeEmailBodySignOff(
  bodyText: string,
  senderDisplayName?: string
): string {
  const cleanName = resolveRealSenderDisplayName({ senderDisplayName });

  let cleaned = bodyText.replace(FP_KEY_LINE_OR_INLINE_RE, '');

  if (cleanName) {
    cleaned = cleaned.replace(SENDER_PLACEHOLDER_RE, cleanName);
  } else {
    cleaned = cleaned.replace(SENDER_PLACEHOLDER_RE, '');
  }

  // Normalize excessive blank lines created by stripping markers/placeholders
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }

  const normalizedLines: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      blankRun += 1;
      if (blankRun <= 1) normalizedLines.push('');
    } else {
      blankRun = 0;
      normalizedLines.push(line.replace(/[ \t]+$/g, ''));
    }
  }

  if (normalizedLines.length === 0) return '';

  const lastLine = normalizedLines[normalizedLines.length - 1].trim();
  if (cleanName && SIGNOFF_LINE_RE.test(lastLine)) {
    // Only append the name after a formal sign-off (avoid double-appending "Thanks, <msg>")
    normalizedLines.push(cleanName);
  }

  return normalizedLines.join('\n').trim();
}

export function isAllowedGoogleSpreadsheetUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'docs.google.com' || parsed.hostname === 'drive.google.com')
    );
  } catch {
    return false;
  }
}

export function appendSpreadsheetLinkIfMissing(
  bodyText: string,
  spreadsheetTitle: string,
  webViewLink?: string
): string {
  if (!webViewLink || !isAllowedGoogleSpreadsheetUrl(webViewLink)) {
    return bodyText;
  }
  if (bodyText.includes(webViewLink)) {
    return bodyText;
  }

  const safeTitle = sanitizeMimeHeaderLine(spreadsheetTitle) || 'Spreadsheet';
  const linkLine = `Google Sheet link (${safeTitle}): ${webViewLink}`;

  const lines = bodyText.replace(/\r\n/g, '\n').split('\n');
  // Insert right before a trailing sign-off block if present so it reads naturally
  const signOffIdx = (() => {
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i -= 1) {
      if (SIGNOFF_LINE_RE.test(lines[i].trim())) return i;
    }
    return -1;
  })();

  if (signOffIdx > 0) {
    const before = lines.slice(0, signOffIdx);
    while (before.length > 0 && before[before.length - 1].trim() === '') {
      before.pop();
    }
    const after = lines.slice(signOffIdx);
    return [...before, '', linkLine, '', ...after].join('\n');
  }

  return `${bodyText.trim()}\n\n${linkLine}`;
}

export function wrapBase64Lines(base64: string, width = 76): string {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return '';
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += width) {
    chunks.push(clean.slice(i, i + width));
  }
  return chunks.join('\r\n');
}

export function buildRawMimeEmail(params: {
  to: string;
  subject: string;
  bodyText: string;
  idempotencyHeader: string;
  inReplyTo?: string;
  references?: string;
  attachment?: {
    filename: string;
    contentType: string;
    dataBase64: string;
  };
}): string {
  const headers = [
    `To: ${sanitizeMimeHeaderLine(params.to)}`,
    `Subject: ${encodeMimeHeaderWord(params.subject)}`,
    ...(params.inReplyTo
      ? [`In-Reply-To: ${sanitizeMimeHeaderLine(params.inReplyTo)}`]
      : []),
    ...(params.references
      ? [`References: ${sanitizeMimeHeaderLine(params.references)}`]
      : []),
    `X-FlowPilot-Idempotency: ${sanitizeMimeHeaderLine(params.idempotencyHeader)}`,
    'MIME-Version: 1.0',
  ];

  const normalizedBody = params.bodyText.replace(/\r?\n/g, '\r\n');

  if (!params.attachment) {
    headers.push('Content-Type: text/plain; charset="UTF-8"');
    headers.push('Content-Transfer-Encoding: 8bit');
    return [...headers, '', normalizedBody].join('\r\n');
  }

  const boundary = `fp_${crypto.randomBytes(16).toString('hex')}`;
  const safeFilename = sanitizeAttachmentFilename(params.attachment.filename, '.xlsx').replace(
    /["\\]/g,
    '_'
  );
  const safeContentType = sanitizeMimeHeaderLine(params.attachment.contentType) || XLSX_MIME_TYPE;

  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const parts = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    normalizedBody,
    '',
    `--${boundary}`,
    `Content-Type: ${safeContentType}; name="${safeFilename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${safeFilename}"`,
    '',
    wrapBase64Lines(params.attachment.dataBase64),
    `--${boundary}--`,
  ];

  return [...headers, '', ...parts].join('\r\n');
}

export function isValidZipArchiveBytes(buf: Buffer): boolean {
  // XLSX files are OOXML ZIP containers starting with PK\x03\x04 (or PK\x05\x06 / PK\x07\x08)
  if (buf.length < 4) return false;
  return (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  );
}

/**
 * Checks whether a Gmail API response returned a real, non-placeholder message ID.
 * Never accepts empty strings or the legacy fake fallback literal "sent".
 */
export function isValidGmailMessageId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 4 || trimmed.toLowerCase() === 'sent') return false;
  return /^[a-zA-Z0-9_-]+$/.test(trimmed);
}

/**
 * Builds a clean, factual plain-text cover note when sending a Google Sheets
 * .xlsx attachment without relying on Gemini AI availability. Uses only real
 * spreadsheet metadata and the authenticated sender's display name.
 */
export function buildSpreadsheetAttachmentEmailBody(params: {
  recipient: string;
  spreadsheetTitle: string;
  attachmentFilename: string;
  webViewLink?: string;
  senderDisplayName?: string;
}): string {
  const safeTitle = sanitizeMimeHeaderLine(params.spreadsheetTitle) || 'Spreadsheet';
  const safeFilename = sanitizeAttachmentFilename(params.attachmentFilename, '.xlsx');
  const senderName = resolveRealSenderDisplayName({
    senderDisplayName: params.senderDisplayName,
  });

  const lines = [
    'Hello,',
    '',
    `Please find attached "${safeFilename}" exported from Google Sheets ("${safeTitle}").`,
  ];

  if (params.webViewLink && isAllowedGoogleSpreadsheetUrl(params.webViewLink)) {
    lines.push('', `Google Sheet link (${safeTitle}): ${params.webViewLink}`);
  }

  lines.push('', 'Please let me know if you need any updates or have any questions.');
  lines.push('', senderName ? `Best regards,\n${senderName}` : 'Best regards');
  return lines.join('\n');
}

/**
 * Builds a clean, concise thank-you follow-up email without relying on Gemini AI
 * availability and without mentioning any file attachment.
 */
export function buildThankYouFollowUpEmailBody(params: {
  spreadsheetTitle?: string;
  senderDisplayName?: string;
}): string {
  const safeTitle = params.spreadsheetTitle
    ? sanitizeMimeHeaderLine(params.spreadsheetTitle)
    : '';
  const senderName = resolveRealSenderDisplayName({
    senderDisplayName: params.senderDisplayName,
  });

  const bodyLine = safeTitle
    ? `Thank you for your time. I just sent over the "${safeTitle}" spreadsheet — please let me know once you have received it or if you need anything else.`
    : 'Thank you for your time. Please let me know if you received the previous email safely or if there is anything else I can assist with.';

  return ['Hello,', '', bodyLine, '', senderName ? `Best regards,\n${senderName}` : 'Best regards'].join('\n');
}

/**
 * Computes exponential backoff delay with jitter so retries do not hammer
 * upstream Google APIs in lockstep.
 */
export function computeRetryBackoffWithJitterMs(
  attemptIndex: number,
  baseMs = 800,
  maxDelayMs = 8_000
): number {
  const safeAttempt = Math.max(0, Math.floor(attemptIndex));
  const exponential = Math.min(maxDelayMs, baseMs * Math.pow(2, safeAttempt));
  const jitter = Math.floor(Math.random() * Math.max(150, Math.floor(exponential * 0.25)));
  return Math.min(maxDelayMs, exponential + jitter);
}

export interface SafeGmailSendResult {
  id: string;
  attempts: number;
  verifiedVia: 'send_response' | 'thread_metadata' | 'sent_search';
}

/**
 * Sends a Gmail message via `POST messages/send` with safe retry semantics:
 * - Never blindly retries a failed POST without first verifying via
 *   `verifyAlreadySent()` whether the previous attempt actually landed in Sent.
 * - Uses exponential backoff with jitter on transient errors (429/500/502/503/504/network).
 * - Requires a real Gmail message ID from the API before reporting success.
 */
export async function sendGmailMessageWithSafeRetry(params: {
  sendFn: () => Promise<{ status: number; id?: string; retryable: boolean; retryAfterMs?: number; errorMessage?: string }>;
  verifyAlreadySent: () => Promise<{ id: string; source: 'thread_metadata' | 'sent_search' } | null>;
  maxAttempts?: number;
  baseDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onError?: (info: { status: number; message: string; retryable: boolean; retryAfterMs?: number }) => Error;
}): Promise<SafeGmailSendResult> {
  const maxAttempts = Math.min(4, Math.max(1, params.maxAttempts ?? 3));
  const baseDelayMs = params.baseDelayMs ?? 800;
  const sleep =
    params.sleepFn ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastFailure: {
    status: number;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
  } | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // Before any retry after an ambiguous/transient failure, confirm the prior
    // request did not already send the email remotely (zero duplicates).
    if (attempt > 0) {
      const remoteExisting = await params.verifyAlreadySent().catch(() => null);
      if (remoteExisting && isValidGmailMessageId(remoteExisting.id)) {
        return {
          id: remoteExisting.id.trim(),
          attempts: attempt,
          verifiedVia: remoteExisting.source,
        };
      }
    }

    const result = await params.sendFn();
    if (result.status >= 200 && result.status < 300) {
      if (isValidGmailMessageId(result.id)) {
        return {
          id: result.id.trim(),
          attempts: attempt + 1,
          verifiedVia: 'send_response',
        };
      }

      // Gmail returned HTTP 2xx without a valid message ID — check Sent once before failing
      const confirmed = await params.verifyAlreadySent().catch(() => null);
      if (confirmed && isValidGmailMessageId(confirmed.id)) {
        return {
          id: confirmed.id.trim(),
          attempts: attempt + 1,
          verifiedVia: confirmed.source,
        };
      }

      const missingIdMsg =
        'Gmail API returned success without a valid message ID. Could not verify that the email was sent.';
      lastFailure = {
        status: 502,
        message: missingIdMsg,
        retryable: false,
      };
      break;
    }

    const message =
      result.errorMessage || `Gmail API send failed (HTTP ${result.status}).`;
    lastFailure = {
      status: result.status,
      message,
      retryable: result.retryable,
      retryAfterMs: result.retryAfterMs,
    };

    if (!result.retryable || attempt >= maxAttempts - 1) {
      break;
    }

    // For 429 rate limits, avoid blocking a serverless request for minutes
    if (
      result.status === 429 &&
      typeof result.retryAfterMs === 'number' &&
      result.retryAfterMs > 10_000
    ) {
      break;
    }

    const waitMs =
      typeof result.retryAfterMs === 'number' &&
      result.retryAfterMs > 0 &&
      result.retryAfterMs <= 10_000
        ? result.retryAfterMs
        : computeRetryBackoffWithJitterMs(attempt, baseDelayMs);
    await sleep(waitMs);
  }

  const finalErr = lastFailure ?? {
    status: 500,
    message: 'Gmail API send failed unexpectedly.',
    retryable: false,
  };
  if (params.onError) {
    throw params.onError(finalErr);
  }
  const fallbackErr = new Error(finalErr.message);
  throw fallbackErr;
}

