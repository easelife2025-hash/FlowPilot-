export type DriveFileCategory =
  | 'folder'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'pdf'
  | 'image'
  | 'archive'
  | 'text'
  | 'audio'
  | 'video'
  | 'shortcut'
  | 'other';

export interface DriveOrganizationRule {
  id: string;
  label?: string;
  fileTypes?: string[];
  extensions?: string[];
  nameKeywords?: string[];
  contentKeywords?: string[];
  sourceFolder?: string;
  minAgeDays?: number;
  targetFolder: string;
  namingPattern?: string;
}

export interface DriveDocumentClassification {
  fileId: string;
  fileName: string;
  mimeType: string;
  fileCategory: DriveFileCategory;
  documentCategory: string;
  confidenceScore: number;
  confidenceLevel: 'high' | 'medium' | 'low';
  uncertain: boolean;
  uncertaintyReason?: string;
  candidateCategories?: string[];
  summary: string;
  suggestedFolder?: string;
  targetFolderId?: string;
  folderPermissionOk?: boolean;
  permissionNote?: string;
  duplicateStatus?: 'unique' | 'duplicate_in_batch' | 'duplicate_in_destination';
  duplicateOfFileId?: string;
  duplicateOfName?: string;
  userSelectedCategory?: string;
  userSelectedFolder?: string;
  userSkipped?: boolean;
}

export interface DriveUserClarificationDecision {
  fileId: string;
  action: 'assign' | 'skip';
  category?: string;
  targetFolder?: string;
  decidedAtMs: number;
}

export interface DriveFilenameSuggestion {
  fileId: string;
  currentName: string;
  suggestedName: string;
  reason: string;
  category: DriveFileCategory;
  ownedByMe: boolean;
  canRename: boolean;
}

export interface DrivePlannedOperation {
  fileId: string;
  currentName: string;
  proposedName: string;
  mimeType: string;
  category: DriveFileCategory;
  currentParentIds: string[];
  currentFolderLabel?: string;
  targetFolderName?: string;
  targetFolderId?: string;
  driveId?: string;
  sharedDriveName?: string;
  actionKind:
    | 'move'
    | 'rename'
    | 'move_and_rename'
    | 'skip_permission'
    | 'skip_duplicate'
    | 'needs_clarification'
    | 'noop';
  matchedRule?: string;
  classificationCategory?: string;
  confidenceScore?: number;
  confidenceLevel?: 'high' | 'medium' | 'low';
  uncertain?: boolean;
  uncertaintyReason?: string;
  candidateCategories?: string[];
  documentSummary?: string;
  duplicateOfFileId?: string;
  duplicateOfName?: string;
  folderPermissionOk?: boolean;
  userDecision?: 'assign' | 'skip';
  userSelectedCategory?: string;
  userSelectedFolder?: string;
  ownedByMe: boolean;
  ownerEmails: string[];
  canMove: boolean;
  canRename: boolean;
  skipReason?: string;
  webViewLink?: string;
}

export interface DriveDuplicateFileEntry {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  md5Checksum?: string;
  sha256Checksum?: string;
  modifiedTime?: string;
  driveId?: string;
  ownedByMe: boolean;
  webViewLink?: string;
  parents: string[];
}

export interface DriveDuplicateGroup {
  groupId: string;
  matchReason:
    | 'exact_file_id'
    | 'sha256_checksum'
    | 'md5_checksum'
    | 'size_and_normalized_name'
    | 'similar_name';
  confidence: 'exact' | 'high' | 'medium';
  matchValue: string;
  totalSizeBytes: number;
  files: DriveDuplicateFileEntry[];
}

export interface DriveOldFileCandidate {
  fileId: string;
  name: string;
  mimeType: string;
  category: DriveFileCategory;
  sizeBytes: number;
  lastActivityIso?: string;
  daysInactive: number;
  ownedByMe: boolean;
  driveId?: string;
  webViewLink?: string;
}

export interface DriveReportSummary {
  searchedCount: number;
  sharedDrivesChecked: number;
  fileTypesIdentified: Record<string, number>;
  contentReadCount: number;
  classifiedCount?: number;
  uncertainCount?: number;
  duplicateSkippedCount?: number;
  classifications?: DriveDocumentClassification[];
  suggestedNamesCount: number;
  duplicateGroups: DriveDuplicateGroup[];
  oldOrUnusedFiles: DriveOldFileCandidate[];
  plannedOperations: DrivePlannedOperation[];
  appliedCount: number;
  skippedPermissionCount: number;
  errorCount: number;
  permissionErrors: string[];
  completionSummary?: string;
}

export interface GmailDriveAttachmentResult {
  messageId: string;
  attachmentId: string;
  sender: string;
  senderEmail?: string;
  emailSubject?: string;
  attachmentFilename: string;
  fileType: string;
  mimeType: string;
  folderName: string;
  folderPath: string;
  folderId?: string;
  driveFileId?: string;
  webViewLink?: string;
  folderResolution: 'reused' | 'created';
  status: 'uploaded' | 'skipped_duplicate' | 'failed';
  routedAsFallback?: boolean;
  reason?: string;
  errorDetail?: string;
  sha256?: string;
}

/**
 * Serializes a DriveOrganizationRule into a compact, human-readable string
 * compatible with workflow SafeConfigMap string[] limits (<= 220 chars).
 */
export function serializeDriveOrganizationRule(
  rule: DriveOrganizationRule
): string {
  const conditions: string[] = [];
  if (rule.fileTypes && rule.fileTypes.length > 0) {
    conditions.push(`type=${rule.fileTypes.map((s) => s.trim()).filter(Boolean).join(',')}`);
  }
  if (rule.extensions && rule.extensions.length > 0) {
    conditions.push(`ext=${rule.extensions.map((s) => s.trim().replace(/^\./, '')).filter(Boolean).join(',')}`);
  }
  if (rule.nameKeywords && rule.nameKeywords.length > 0) {
    conditions.push(`keywords=${rule.nameKeywords.map((s) => s.trim()).filter(Boolean).join(',')}`);
  }
  if (rule.contentKeywords && rule.contentKeywords.length > 0) {
    conditions.push(`content=${rule.contentKeywords.map((s) => s.trim()).filter(Boolean).join(',')}`);
  }
  if (rule.sourceFolder?.trim()) {
    conditions.push(`source=${rule.sourceFolder.trim()}`);
  }
  if (typeof rule.minAgeDays === 'number' && Number.isFinite(rule.minAgeDays) && rule.minAgeDays > 0) {
    conditions.push(`minAgeDays=${Math.round(rule.minAgeDays)}`);
  }

  const actions: string[] = [];
  if (rule.targetFolder.trim()) {
    actions.push(`folder=${rule.targetFolder.trim()}`);
  }
  if (rule.namingPattern?.trim()) {
    actions.push(`rename=${rule.namingPattern.trim()}`);
  }

  const lhs = conditions.length > 0 ? conditions.join('; ') : 'all=true';
  const rhs = actions.join('; ');
  return `${lhs} => ${rhs}`.slice(0, 220);
}

/**
 * Parses serialized rule expressions ("type=pdf; keywords=invoice => folder=Finance/Invoices; rename={date}_{name}")
 * OR JSON strings OR simple "keyword -> Folder" shorthand into structured rules.
 */
export function parseDriveOrganizationRules(
  rawRules: unknown
): DriveOrganizationRule[] {
  if (!Array.isArray(rawRules)) return [];

  const parsed: DriveOrganizationRule[] = [];
  rawRules.forEach((item, index) => {
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const targetFolder =
        typeof obj.targetFolder === 'string' ? obj.targetFolder.trim() : '';
      if (!targetFolder && typeof obj.namingPattern !== 'string') return;
      parsed.push({
        id: typeof obj.id === 'string' && obj.id ? obj.id : `rule_${index + 1}`,
        label: typeof obj.label === 'string' ? obj.label : undefined,
        fileTypes: Array.isArray(obj.fileTypes)
          ? obj.fileTypes.map(String).filter(Boolean)
          : undefined,
        extensions: Array.isArray(obj.extensions)
          ? obj.extensions.map(String).filter(Boolean)
          : undefined,
        nameKeywords: Array.isArray(obj.nameKeywords)
          ? obj.nameKeywords.map(String).filter(Boolean)
          : undefined,
        contentKeywords: Array.isArray(obj.contentKeywords)
          ? obj.contentKeywords.map(String).filter(Boolean)
          : undefined,
        sourceFolder:
          typeof obj.sourceFolder === 'string' ? obj.sourceFolder : undefined,
        minAgeDays:
          typeof obj.minAgeDays === 'number' ? obj.minAgeDays : undefined,
        targetFolder,
        namingPattern:
          typeof obj.namingPattern === 'string' ? obj.namingPattern : undefined,
      });
      return;
    }

    if (typeof item !== 'string') return;
    const raw = item.trim();
    if (!raw) return;

    if (raw.startsWith('{')) {
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        const nested = parseDriveOrganizationRules([obj]);
        if (nested.length > 0) {
          parsed.push(...nested);
          return;
        }
      } catch {
        // Fall through to expression parser
      }
    }

    const arrowSplit = raw.split(/=>|->/);
    const lhs = arrowSplit.length > 1 ? arrowSplit[0].trim() : '';
    const rhs = (arrowSplit.length > 1 ? arrowSplit.slice(1).join('=>') : raw).trim();

    const rule: DriveOrganizationRule = {
      id: `rule_${index + 1}`,
      targetFolder: '',
    };

    const parseTokens = (segment: string) =>
      segment
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean);

    for (const token of parseTokens(lhs)) {
      const eqIdx = token.indexOf('=');
      if (eqIdx === -1) {
        rule.nameKeywords = [
          ...(rule.nameKeywords ?? []),
          ...token.split(',').map((s) => s.trim()).filter(Boolean),
        ];
        continue;
      }
      const key = token.slice(0, eqIdx).trim().toLowerCase();
      const val = token.slice(eqIdx + 1).trim();
      const list = val.split(',').map((s) => s.trim()).filter(Boolean);
      if (key === 'type' || key === 'types' || key === 'filetype') {
        rule.fileTypes = list.map((s) => s.toLowerCase());
      } else if (key === 'ext' || key === 'extension' || key === 'extensions') {
        rule.extensions = list.map((s) => s.replace(/^\./, '').toLowerCase());
      } else if (key === 'keyword' || key === 'keywords' || key === 'name') {
        rule.nameKeywords = list;
      } else if (key === 'content' || key === 'text') {
        rule.contentKeywords = list;
      } else if (key === 'source' || key === 'sourcefolder') {
        rule.sourceFolder = val;
      } else if (key === 'minagedays' || key === 'age') {
        const num = Number.parseInt(val, 10);
        if (Number.isFinite(num) && num > 0) rule.minAgeDays = num;
      }
    }

    for (const token of parseTokens(rhs)) {
      const eqIdx = token.indexOf('=');
      if (eqIdx === -1) {
        if (!rule.targetFolder) rule.targetFolder = token;
        continue;
      }
      const key = token.slice(0, eqIdx).trim().toLowerCase();
      const val = token.slice(eqIdx + 1).trim();
      if (key === 'folder' || key === 'target' || key === 'targetfolder') {
        rule.targetFolder = val;
      } else if (key === 'rename' || key === 'namingpattern' || key === 'name') {
        rule.namingPattern = val;
      }
    }

    if (rule.targetFolder || rule.namingPattern) {
      parsed.push(rule);
    }
  });

  return parsed;
}
