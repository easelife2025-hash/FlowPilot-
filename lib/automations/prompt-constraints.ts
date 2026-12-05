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
]);

const NUMBER_WORD_MAP: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};

export interface ExtractedGmailPromptConstraints {
  senderFilter?: string;
  draftsPerMessage?: number;
  allMatching?: boolean;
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

  // 2. Extract exact number of draft options per email ("only 2 drafts", "write 2 separate drafts", "two drafts")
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

  // 3. Detect whether user wants every/all matching emails processed
  if (
    /\b(?:for\s+)?(?:every|all|each)\b(?:\s+[a-z0-9._@+-]+){0,3}\s+\b(?:emails?|messages?|threads?|mails?)\b/i.test(
      trimmed
    ) ||
    /\ball\s+matching\b/i.test(trimmed)
  ) {
    result.allMatching = true;
  }

  return result;
}
