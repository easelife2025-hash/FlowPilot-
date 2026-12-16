const STOP_SENDER_WORDS = new Set([
  'which',
  'whom',
  'whose',
  'what',
  'where',
  'when',
  'why',
  'how',
  'my',
  'your',
  'our',
  'their',
  'his',
  'her',
  'its',
  'this',
  'that',
  'these',
  'those',
  'any',
  'anyone',
  'anybody',
  'someone',
  'somebody',
  'every',
  'everyone',
  'everybody',
  'all',
  'some',
  'no',
  'none',
  'other',
  'others',
  'another',
  'the',
  'a',
  'an',
  'me',
  'you',
  'us',
  'them',
  'gmail',
  'inbox',
  'email',
  'emails',
  'mail',
  'message',
  'messages',
  'client',
  'clients',
  'customer',
  'customers',
  'user',
  'users',
  'people',
  'senders',
  'sender',
  'today',
  'yesterday',
  'promotional',
  'promotions',
  'promotion',
  'marketing',
  'social',
  'updates',
  'forums',
  'incoming',
  'new',
  'reply',
  'replies',
  'polite',
  'automated',
]);

const NUMBER_WORD_MAP: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};

export type GmailCategoryFilter = 'promotions' | 'social' | 'updates' | 'forums';

export interface ExtractedGmailPromptConstraints {
  senderFilter?: string;
  categoryFilter?: GmailCategoryFilter;
  draftsPerMessage?: number;
  allMatching?: boolean;
  autoSend?: boolean;
}

export function extractGmailConstraintsFromText(
  text: string | undefined
): ExtractedGmailPromptConstraints {
  if (!text || typeof text !== 'string') return {};
  const trimmed = text.trim();
  if (!trimmed) return {};

  const result: ExtractedGmailPromptConstraints = {};

  // 1. Extract explicit sender constraints ("only coming from X", "emails from X", "sent by X", etc.)
  const senderPatterns = [
    /\b(?:only\s+)?(?:coming\s+from|sent\s+by|from)\s+["']?([a-zA-Z0-9._@+-]+(?:\s+[a-zA-Z0-9._@+-]+)?)["']?(?=\s*(?:\(|,|;|\.|\band\b|\bnot\b|\bin\b|\bto\b|\bfor\b|\bwith\b|\babout\b|\bregarding\b|\bemails?\b|\bmessages?\b|$))/gi,
  ];

  for (const regex of senderPatterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(trimmed)) !== null) {
      const candidate = match[1]
        .replace(/^["']|["']$/g, '')
        .replace(/[.,;:!?]+$/, '')
        .trim();
      if (!candidate || candidate.length < 2) continue;

      const words = candidate.toLowerCase().split(/\s+/);
      if (words.every((w) => STOP_SENDER_WORDS.has(w))) continue;
      if (STOP_SENDER_WORDS.has(words[0])) continue;

      // Ignore phrases like "from Trustmrr emails" if somehow trailing noun remained
      const cleanedWords = candidate
        .split(/\s+/)
        .filter((w) => !STOP_SENDER_WORDS.has(w.toLowerCase()));
      const finalCandidate = cleanedWords.join(' ').trim();
      if (finalCandidate.length >= 2) {
        result.senderFilter = finalCandidate;
        break;
      }
    }
    if (result.senderFilter) break;
  }

  // 2. Detect Gmail inbox category filters ("promotional emails", "promotions tab", etc.)
  if (/\b(?:promotional|promotions|promo|marketing)\s+(?:emails?|messages?|mails?|threads?|tab|category)\b/i.test(trimmed) ||
      /\b(?:only\s+for|category)\s+promotions?\b/i.test(trimmed)) {
    result.categoryFilter = 'promotions';
  } else if (/\bsocial\s+(?:emails?|messages?|mails?|tab|category)\b/i.test(trimmed)) {
    result.categoryFilter = 'social';
  } else if (/\bupdates\s+(?:emails?|messages?|mails?|tab|category)\b/i.test(trimmed)) {
    result.categoryFilter = 'updates';
  } else if (/\bforums\s+(?:emails?|messages?|mails?|tab|category)\b/i.test(trimmed)) {
    result.categoryFilter = 'forums';
  }

  // 3. Extract exact number of draft options per email ("only 2 drafts", "write 2 separate drafts", "two drafts")
  const draftCountMatch =
    trimmed.match(
      /(?:write|create|generate|prepare|make|draft)\s+(?:only\s+)?(\d+|one|two|three|four|five)\s+(?:reply\s+|email\s+|separate\s+|different\s+|distinct\s+)?(?:drafts?|options?|variants?|versions?)\b/i
    ) ||
    trimmed.match(
      /\b(?:only\s+)?(\d+|one|two|three|four|five)\s+(?:reply\s+|email\s+|separate\s+|different\s+|distinct\s+)?drafts?\b/i
    );

  if (draftCountMatch?.[1]) {
    const rawCount = draftCountMatch[1].toLowerCase();
    const numeric = NUMBER_WORD_MAP[rawCount] ?? Number.parseInt(rawCount, 10);
    if (Number.isFinite(numeric) && numeric >= 1) {
      result.draftsPerMessage = Math.max(1, Math.min(5, numeric));
    }
  }

  // 4. Detect whether user wants every/all matching emails processed
  if (
    /\b(?:for\s+)?(?:every|all|each)\b(?:\s+[a-z0-9._@+-]+){0,3}\s+\b(?:emails?|messages?|threads?|mails?)\b/i.test(
      trimmed
    ) ||
    /\b(?:only\s+)?for\s+(?:promotional|promotions|marketing|incoming|new)\s+(?:emails?|messages?|threads?|mails?)\b/i.test(
      trimmed
    ) ||
    /\ball\s+matching\b/i.test(trimmed) ||
    /\bat\s+the\s+time\s+it\s+arrives\b/i.test(trimmed)
  ) {
    result.allMatching = true;
  }

  // 5. Detect explicit auto-send intent (without drafts / manual approval pause)
  const mentionsDrafts = /\bdrafts?\b/i.test(trimmed);
  const mentionsManualPause =
    /\b(?:ask|wait\s+for|require)\s+(?:my\s+)?approval\b/i.test(trimmed) ||
    /\bchoose\s+1\b/i.test(trimmed);
  const hasAutoSendPhrase =
    /\b(?:(?:send|sent|reply|replied)(?:\s+(?:it|them|replies|emails?|messages?))?\s+automatically|automatically\s+(?:send|sent|reply|replied)|auto-?send|auto-?sent|send\s+(?:and\s+reply\s+)?instantly|send\s+immediately|send\s+without\s+(?:asking|approval|draft))\b/i.test(
      trimmed
    ) ||
    (/\bsend\s+(?:a\s+|an\s+|the\s+|one[- ]word\s+)?["'`][^"'`\r\n]{1,120}["'`]{1,2}[^\r\n]{0,20}\brepl(?:y|ies|yto)\b/i.test(
      trimmed
    ) &&
      !mentionsDrafts) ||
    (/\b(?:send\b(?:\s+(?:it|them|reply|replies))?|reply\s+(?:to\s+(?:every|all|each|them)|within|instantly))\b/i.test(
      trimmed
    ) &&
      /\b(?:at\s+the\s+time\s+it\s+arrives|the\s+moment\s+it\s+arrives|when\s+(?:it|they)\s+arrives?|within\s+\d+\s*(?:seconds?|secs?)|instantly|automatically)\b/i.test(
        trimmed
      ));

  if (hasAutoSendPhrase && !mentionsDrafts && !mentionsManualPause) {
    result.autoSend = true;
  }

  return result;
}

export function detectAttachmentOnlyReplyConstraint(
  text: string | undefined
): boolean {
  if (!text || typeof text !== 'string') return false;
  return /\b(?:only\s+(?:to\s+)?(?:senders?|those|people|emails?|mails?|messages?)\s+(?:who\s+)?(?:only\s+)?(?:send(?:ed|t|ing)?|have)\s+with\s+(?:an?\s+)?attachments?|who\s+only\s+(?:send(?:ed|t|ing)?)\s+with\s+(?:an?\s+)?attachments?|only\s+(?:to\s+)?senders?\s+with\s+(?:an?\s+)?attachments?|only\s+(?:emails?|mails?|messages?|senders?)\s+with\s+(?:an?\s+)?attachments?|not\s+every\s+(?:mail|email|message)|only\s+those\s+(?:emails?|mails?)\s+which\s+have\s+(?:extension|attachments?))\b/i.test(
    text
  );
}

const NON_SPECIFIC_GMAIL_FILTER_PATTERN =
  /^(?:all|any|anyone|anybody|everyone|everybody|every|every\s+email|all\s+emails?|all\s+messages?|all\s+senders?|any\s+sender|any\s+email|incoming|incoming\s+emails?|new\s+emails?|new\s+messages?|polite|polite\s+reply|polite\s+replies|none|n\/a|na|null|undefined|unspecified|tbd|to\s+be\s+decided|placeholder|unknown|selected\s+during\s+workflow\s+setup|\*)$/i;

export function sanitizeGmailFilterValue(
  key:
    | 'senderFilter'
    | 'subjectFilter'
    | 'subjectKeywords'
    | 'keywords'
    | 'labelFilter'
    | 'categoryFilter',
  rawValue: unknown
): string | undefined {
  if (typeof rawValue !== 'string') return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;

  if (NON_SPECIFIC_GMAIL_FILTER_PATTERN.test(trimmed)) {
    return undefined;
  }

  if (key === 'categoryFilter') {
    const lower = trimmed.toLowerCase();
    if (lower === 'primary' || lower === 'inbox') {
      return undefined;
    }
  }

  if (key === 'keywords') {
    const tokens = trimmed
      .split(/[,|\n;]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && !NON_SPECIFIC_GMAIL_FILTER_PATTERN.test(t));
    if (tokens.length === 0) return undefined;
    return tokens.join(', ');
  }

  return trimmed;
}

