import { ThinkingLevel, Type, type Schema } from '@google/genai';
import { generateContentWithFallback } from '@/lib/server/gemini-client';
import type { FetchedGmailAttachment, FetchedGmailItem } from './types';
import type { DriveFolderIndexEntry } from './drive-automation';

export interface EmailAttachmentRoutingInput {
  attachmentKey: string;
  messageId: string;
  attachmentId: string;
  senderDisplay: string;
  senderEmail: string;
  subject: string;
  dateIso: string;
  bodyExcerpt: string;
  filename: string;
  mimeType: string;
  fileType: string;
  sizeBytes: number;
  labelIds: string[];
  matchedRuleTargetFolder?: string;
}

export interface EmailAttachmentRoutingDecision {
  attachmentKey: string;
  isRelevantToRule: boolean;
  contextCategory: string;
  matchedExistingFolderId?: string;
  matchedExistingFolderPath?: string;
  destinationFolderPath: string;
  routedAsFallback: boolean;
  reason: string;
  usedAi: boolean;
}

const ATTACHMENT_ROUTING_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    decisions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          attachmentKey: { type: Type.STRING },
          isRelevantToRule: {
            type: Type.BOOLEAN,
            description:
              'True if the email and attachment align with the user workflow instruction; false if unrelated, promotional, low-priority, newsletter signature, or off-topic.',
          },
          contextCategory: {
            type: Type.STRING,
            description:
              'Concise freeform label describing the email/attachment purpose (e.g. client_project, personal_health, education_coursework, legal_agreement, finance_tax, unrelated_low_priority).',
          },
          matchedExistingFolderPath: {
            type: Type.STRING,
            description:
              'Exact fullPath from existingDriveFolders if a suitable folder already exists and should be reused; empty string if a new folder should be created.',
          },
          destinationFolderPath: {
            type: Type.STRING,
            description:
              'Clean relative Drive folder path (e.g. "Acme Architecture" or "Personal/Medical" or fallbackFolderName). Must not start with "My Drive/".',
          },
          reason: {
            type: Type.STRING,
            description:
              'One concise sentence explaining why this email context and attachment belong in this folder.',
          },
        },
        required: [
          'attachmentKey',
          'isRelevantToRule',
          'contextCategory',
          'destinationFolderPath',
          'reason',
        ],
      },
    },
  },
  required: ['decisions'],
};

export function describeEmailAttachmentFileType(
  filename: string,
  mimeType: string
): string {
  const lowerName = (filename || '').toLowerCase();
  const lowerMime = (mimeType || '').toLowerCase();
  const extMatch = lowerName.match(/\.([a-z0-9]{1,8})$/i);
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '';

  if (ext === '.pdf' || lowerMime.includes('pdf')) {
    return `PDF (${ext || '.pdf'})`;
  }
  if (
    ext === '.xlsx' ||
    ext === '.xls' ||
    ext === '.xlsm' ||
    ext === '.ods' ||
    lowerMime.includes('spreadsheet') ||
    lowerMime.includes('ms-excel')
  ) {
    return `Excel Spreadsheet (${ext || '.xlsx'})`;
  }
  if (ext === '.csv' || lowerMime === 'text/csv') {
    return 'CSV Spreadsheet (.csv)';
  }
  if (
    ext === '.doc' ||
    ext === '.docx' ||
    ext === '.odt' ||
    ext === '.rtf' ||
    lowerMime.includes('wordprocessingml') ||
    lowerMime.includes('msword')
  ) {
    return `Word Document (${ext || '.docx'})`;
  }
  if (
    ext === '.ppt' ||
    ext === '.pptx' ||
    lowerMime.includes('presentation') ||
    lowerMime.includes('powerpoint')
  ) {
    return `Presentation (${ext || '.pptx'})`;
  }
  if (
    lowerMime.startsWith('image/') ||
    /\.(png|jpe?g|gif|webp|tiff?|bmp|svg|heic)$/i.test(lowerName)
  ) {
    return `Image (${ext || lowerMime.replace('image/', '.')})`;
  }
  if (
    ext === '.txt' ||
    ext === '.md' ||
    ext === '.json' ||
    lowerMime.startsWith('text/')
  ) {
    return `Text Document (${ext || '.txt'})`;
  }
  if (/\.(zip|tar|gz|rar|7z)$/i.test(lowerName) || lowerMime.includes('zip')) {
    return `Archive (${ext || '.zip'})`;
  }
  if (ext) {
    return `File (${ext})`;
  }
  return lowerMime || 'Attachment';
}

export function sanitizeDriveFolderPathInput(rawPath: string): string {
  const stripped = (rawPath || '')
    .trim()
    .replace(/^my drive\s*[/>]\s*/i, '')
    .replace(/\\/g, '/');
  const segments = stripped
    .split('/')
    .map((seg) =>
      seg
        .replace(/[:*?"<>|\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^\.+|\.+$/g, '')
        .trim()
        .slice(0, 80)
    )
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  return segments.join('/');
}

export function extractSenderPartsFromHeader(fromHeader: string): {
  displayName: string;
  email: string;
  cleanSenderLabel: string;
} {
  const raw = (fromHeader || '').replace(/[\r\n]+/g, ' ').trim();
  const angleMatch = raw.match(/^(.*?)<([^<>@\s]+@[^<>@\s]+)>/);
  let displayName = '';
  let email = '';

  if (angleMatch) {
    displayName = angleMatch[1].replace(/^["'\s]+|["'\s]+$/g, '').trim();
    email = angleMatch[2].trim().toLowerCase();
  } else {
    const emailMatch = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    email = emailMatch ? emailMatch[0].toLowerCase() : '';
  }

  let cleanSenderLabel = displayName;
  if (!cleanSenderLabel && email) {
    const [localPart, domainPart] = email.split('@');
    if (
      localPart &&
      !/^(noreply|no-reply|info|billing|support|admin|hello|notifications)$/i.test(
        localPart
      )
    ) {
      cleanSenderLabel = localPart
        .split(/[._-]+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    } else if (domainPart) {
      cleanSenderLabel = domainPart;
    }
  }
  if (!cleanSenderLabel) {
    cleanSenderLabel = raw || 'Unknown Sender';
  }

  return {
    displayName: displayName || cleanSenderLabel,
    email,
    cleanSenderLabel: sanitizeDriveFolderPathInput(cleanSenderLabel) || 'Unknown Sender',
  };
}

function isLowPriorityOrPromotionalEmail(item: EmailAttachmentRoutingInput): boolean {
  const lowerFilename = item.filename.toLowerCase();
  const lowerContext = `${item.subject} ${item.senderDisplay} ${item.senderEmail} ${item.bodyExcerpt}`.toLowerCase();
  const isSignatureIcon =
    /\.(png|jpe?g|gif|webp)$/i.test(lowerFilename) &&
    item.sizeBytes > 0 &&
    item.sizeBytes < 20_000 &&
    /^(image0+|logo|icon|banner|footer|signature|smime)/i.test(lowerFilename);
  const isPromoLabel = item.labelIds.some(
    (l) => l === 'CATEGORY_PROMOTIONS' || l === 'CATEGORY_SOCIAL'
  );
  const looksPromo =
    /\b(unsubscribe|no-?reply|newsletter|promotional offer|flash sale|webinar invite|marketing digest)\b/i.test(
      lowerContext
    ) || /no-?reply@/i.test(item.senderEmail);

  return isSignatureIcon || isPromoLabel || looksPromo;
}

function matchExistingFolderForHint(
  hintPathOrName: string,
  existingFolders: DriveFolderIndexEntry[]
): DriveFolderIndexEntry | undefined {
  const cleanHint = sanitizeDriveFolderPathInput(hintPathOrName);
  if (!cleanHint || existingFolders.length === 0) return undefined;
  const lowerHint = cleanHint.toLowerCase();

  // 1. Exact fullPath or relative-from-My-Drive match
  const exactFull = existingFolders.find((f) => {
    const rel = sanitizeDriveFolderPathInput(f.fullPath).toLowerCase();
    return rel === lowerHint || f.fullPath.toLowerCase() === hintPathOrName.trim().toLowerCase();
  });
  if (exactFull) return exactFull;

  // 2. If hint is a single folder name (e.g. "Acme Corp"), look for matching folder name
  if (!cleanHint.includes('/')) {
    const exactLeaf = existingFolders.find(
      (f) => f.name.trim().toLowerCase() === lowerHint
    );
    if (exactLeaf) return exactLeaf;
  } else {
    // 3. Nested suffix match (e.g. "Clients/Acme Corp" inside "My Drive / Work / Clients / Acme Corp")
    const suffixTarget = `/${lowerHint}`;
    const suffixMatch = existingFolders.find((f) =>
      sanitizeDriveFolderPathInput(f.fullPath).toLowerCase().endsWith(suffixTarget)
    );
    if (suffixMatch) return suffixMatch;
  }

  return undefined;
}

export function buildRoutingInputFromGmailItem(
  msg: FetchedGmailItem,
  att: FetchedGmailAttachment,
  matchedRuleTargetFolder?: string
): EmailAttachmentRoutingInput {
  const senderParts = extractSenderPartsFromHeader(msg.from);
  return {
    attachmentKey: `${msg.id}::${att.attachmentId}`,
    messageId: msg.id,
    attachmentId: att.attachmentId,
    senderDisplay: senderParts.cleanSenderLabel,
    senderEmail: senderParts.email,
    subject: msg.subject || '(No subject)',
    dateIso: new Date(msg.internalDateMs || Date.now()).toISOString().slice(0, 10),
    bodyExcerpt: (msg.bodyText || msg.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 1100),
    filename: att.filename,
    mimeType: att.mimeType || 'application/octet-stream',
    fileType: describeEmailAttachmentFileType(att.filename, att.mimeType),
    sizeBytes: att.size || 0,
    labelIds: Array.isArray(msg.labelIds) ? msg.labelIds : [],
    matchedRuleTargetFolder,
  };
}

export async function planEmailAttachmentsWithAI(params: {
  instructionSummary: string;
  organizationInstructions?: string;
  destinationFolder?: string;
  fallbackFolderName?: string;
  fallbackRule?: string;
  aiContextRouting?: boolean;
  existingFolders: DriveFolderIndexEntry[];
  items: EmailAttachmentRoutingInput[];
  plannerOverride?: (
    items: EmailAttachmentRoutingInput[]
  ) => Promise<EmailAttachmentRoutingDecision[]>;
}): Promise<EmailAttachmentRoutingDecision[]> {
  if (params.items.length === 0) return [];

  const fallbackFolder =
    sanitizeDriveFolderPathInput(params.fallbackFolderName || '') ||
    'Other Attachments';

  if (params.plannerOverride) {
    return params.plannerOverride(params.items);
  }

  const fixedFallbackDecisions = new Map<string, EmailAttachmentRoutingDecision>();
  const needsAiItems: EmailAttachmentRoutingInput[] = [];

  for (const item of params.items) {
    if (item.matchedRuleTargetFolder?.trim()) {
      const target = sanitizeDriveFolderPathInput(
        item.matchedRuleTargetFolder.replace(
          /\{(sender|sendername|client|clientname|from)\}/gi,
          item.senderDisplay
        )
      ) || fallbackFolder;
      const existing = matchExistingFolderForHint(target, params.existingFolders);
      fixedFallbackDecisions.set(item.attachmentKey, {
        attachmentKey: item.attachmentKey,
        isRelevantToRule: true,
        contextCategory: 'custom_rule_match',
        matchedExistingFolderId: existing?.id,
        matchedExistingFolderPath: existing?.fullPath,
        destinationFolderPath: existing
          ? sanitizeDriveFolderPathInput(existing.fullPath) || target
          : target,
        routedAsFallback: false,
        reason: 'Matched your custom organisation rule.',
        usedAi: false,
      });
    } else {
      needsAiItems.push(item);
    }
  }

  const aiDecisionsMap = new Map<string, EmailAttachmentRoutingDecision>();
  const shouldUseAi =
    needsAiItems.length > 0 && params.aiContextRouting !== false;

  if (shouldUseAi) {
    const folderListText =
      params.existingFolders.length > 0
        ? params.existingFolders
            .slice(0, 80)
            .map((f) => `- ${f.fullPath} (name: "${f.name}")`)
            .join('\n')
        : '(No existing folders listed yet — propose clear, descriptive folder paths.)';

    const attachmentPayloads = needsAiItems.slice(0, 15).map((item) => ({
      attachmentKey: item.attachmentKey,
      senderDisplay: item.senderDisplay,
      senderEmail: item.senderEmail,
      subject: item.subject,
      date: item.dateIso,
      emailBodyExcerpt: item.bodyExcerpt,
      attachmentFilename: item.filename,
      fileType: item.fileType,
      sizeBytes: item.sizeBytes,
      labels: item.labelIds.filter((l) => l.startsWith('CATEGORY_') || l === 'IMPORTANT'),
    }));

    const userRuleText = [
      `Primary workflow goal: ${params.instructionSummary}`,
      params.organizationInstructions
        ? `Detailed user organisation instructions: ${params.organizationInstructions}`
        : null,
      params.destinationFolder &&
      !/selected during workflow setup|ai-organized/i.test(params.destinationFolder)
        ? `Default base folder hint: ${params.destinationFolder}`
        : null,
      `Fallback folder for unrelated / low-priority / non-matching attachments: "${fallbackFolder}"`,
      params.fallbackRule
        ? `User's custom rule for unrelated / low-priority attachments: ${params.fallbackRule}`
        : 'Rule for unrelated / low-priority attachments: Never discard or delete files; route unrelated, promotional, or low-priority attachments into the fallback folder.',
    ]
      .filter(Boolean)
      .join('\n');

    const prompt = `Analyze the complete email context (sender, subject, email body, attachment filename, and file type) to choose the most accurate Google Drive folder for each attachment.

USER INSTRUCTIONS & FALLBACK SETTINGS:
${userRuleText}

EXISTING GOOGLE DRIVE FOLDERS (REUSE matching folders instead of creating duplicates):
${folderListText}

ATTACHMENTS TO ORGANISE:
${JSON.stringify(attachmentPayloads, null, 2)}

DECISION RULES:
1. Understand the full email context — do NOT rely solely on file extensions or sender display names. Determine whether each file relates to a client project, personal activity, education, business operation, finance, legal, medical, etc.
2. If the user instruction specifies naming folders after a client/sender (e.g. "folder named after the sender" for project clients), check EXISTING GOOGLE DRIVE FOLDERS first for an existing folder matching that client/sender (even nested inside e.g. "Clients/..." or "Projects/...") and return its exact fullPath in matchedExistingFolderPath. If none exists, propose a clean understandable folder path in destinationFolderPath.
3. For open-ended requests (e.g. personal documents, study notes, receipts, general work), inspect the email subject & body to pick a clear contextual folder (e.g. "Personal/Health", "Education/Coursework", "Projects/Northstar", or reuse a fitting existing folder).
4. If an attachment is promotional, a newsletter graphic/signature logo, spam, off-topic, or low-priority compared to the user's goal, set isRelevantToRule=false and destinationFolderPath="${fallbackFolder}". NEVER recommend deleting or dropping any file.
5. Return relative Drive folder paths without leading "My Drive/" in destinationFolderPath.`;

    try {
      const { response } = await generateContentWithFallback(
        {
          contents: prompt,
          config: {
            systemInstruction:
              'You are a careful Google Drive filing assistant. Return strict JSON routing every attachment to either the best existing/new contextual folder or the fallback folder.',
            responseMimeType: 'application/json',
            responseSchema: ATTACHMENT_ROUTING_SCHEMA,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            temperature: 0.1,
          },
        },
        {
          callerContext: 'execution',
          attemptTimeoutMs: 10_000,
          totalBudgetMs: 32_000,
          maxRetriesPerModel: 0,
          overloadRecoveryDelayMs: 600,
        }
      );

      const rawText = response.text?.trim();
      if (rawText) {
        const parsed = JSON.parse(rawText) as {
          decisions?: Array<{
            attachmentKey?: string;
            isRelevantToRule?: boolean;
            contextCategory?: string;
            matchedExistingFolderPath?: string;
            destinationFolderPath?: string;
            reason?: string;
          }>;
        };
        for (const d of parsed.decisions ?? []) {
          if (!d?.attachmentKey) continue;
          const isRelevant = d.isRelevantToRule !== false;
          let matched = d.matchedExistingFolderPath
            ? matchExistingFolderForHint(
                d.matchedExistingFolderPath,
                params.existingFolders
              )
            : undefined;
          let targetPath = isRelevant
            ? sanitizeDriveFolderPathInput(d.destinationFolderPath || '') || fallbackFolder
            : fallbackFolder;
          if (isRelevant && !matched) {
            matched = matchExistingFolderForHint(targetPath, params.existingFolders);
          }
          if (matched) {
            targetPath = sanitizeDriveFolderPathInput(matched.fullPath) || targetPath;
          }
          const routedAsFallback =
            !isRelevant ||
            targetPath.toLowerCase() === fallbackFolder.toLowerCase();

          aiDecisionsMap.set(d.attachmentKey, {
            attachmentKey: d.attachmentKey,
            isRelevantToRule: isRelevant,
            contextCategory:
              (d.contextCategory || '').trim() ||
              (routedAsFallback ? 'unrelated_low_priority' : 'contextual_document'),
            matchedExistingFolderId: matched?.id,
            matchedExistingFolderPath: matched?.fullPath,
            destinationFolderPath: targetPath,
            routedAsFallback,
            reason:
              (d.reason || '').trim() ||
              (routedAsFallback
                ? `Routed to "${fallbackFolder}" as low-priority or unrelated.`
                : `Filed based on email context into "${targetPath}".`),
            usedAi: true,
          });
        }
      }
    } catch {
      // Deterministic fallback runs cleanly below so attachments are never lost
    }
  }

  // Deterministic resolution for anything not resolved by AI or when AI is bypassed
  return params.items.map((item) => {
    const fixed = fixedFallbackDecisions.get(item.attachmentKey);
    if (fixed) return fixed;

    const aiDecision = aiDecisionsMap.get(item.attachmentKey);
    if (aiDecision) return aiDecision;

    const lowPriority = isLowPriorityOrPromotionalEmail(item);
    const promptSignals = `${params.instructionSummary} ${params.organizationInstructions ?? ''}`.toLowerCase();
    const wantsSenderFolder =
      /\b(named after (?:the )?sender|sender(?:'s)? name|from a (?:project )?client|by sender|client folder)\b/i.test(
        promptSignals
      );

    let targetPath = fallbackFolder;
    let routedAsFallback = true;
    let reason = `Routed unrelated or low-priority attachment to "${fallbackFolder}".`;

    if (!lowPriority) {
      if (wantsSenderFolder && item.senderDisplay) {
        targetPath = item.senderDisplay;
        routedAsFallback = false;
        reason = `Filed attachment from ${item.senderDisplay} using sender folder context.`;
      } else if (
        params.destinationFolder &&
        !/selected during workflow setup|ai-organized/i.test(params.destinationFolder)
      ) {
        targetPath = sanitizeDriveFolderPathInput(params.destinationFolder) || fallbackFolder;
        routedAsFallback =
          targetPath.toLowerCase() === fallbackFolder.toLowerCase();
        reason = `Filed into configured folder "${targetPath}".`;
      } else {
        targetPath = item.senderDisplay || fallbackFolder;
        routedAsFallback = targetPath.toLowerCase() === fallbackFolder.toLowerCase();
        reason = `Organised attachment using email sender context.`;
      }
    }

    const matched = matchExistingFolderForHint(targetPath, params.existingFolders);
    if (matched) {
      targetPath = sanitizeDriveFolderPathInput(matched.fullPath) || targetPath;
    }

    return {
      attachmentKey: item.attachmentKey,
      isRelevantToRule: !lowPriority,
      contextCategory: lowPriority ? 'unrelated_low_priority' : 'contextual_document',
      matchedExistingFolderId: matched?.id,
      matchedExistingFolderPath: matched?.fullPath,
      destinationFolderPath: targetPath,
      routedAsFallback,
      reason,
      usedAi: false,
    };
  });
}
