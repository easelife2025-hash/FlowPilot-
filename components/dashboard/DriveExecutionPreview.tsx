'use client';

import * as React from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  CopyCheck,
  ExternalLink,
  FolderCheck,
  FolderInput,
  FolderPlus,
  HelpCircle,
  Lock,
  Mail,
  Paperclip,
  ShieldAlert,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { sanitizeExternalHttpsUrl } from '@/lib/assistant/types';
import type {
  DriveDocumentClassification,
  DriveDuplicateGroup,
  DrivePlannedOperation,
  DriveReportSummary,
  GmailDriveAttachmentResult,
} from '@/lib/engine/types';

export interface DriveDecisionSubmissionItem {
  fileId: string;
  action: 'assign' | 'skip';
  category?: string;
  targetFolder?: string;
}

const DEFAULT_FOLDER_CHOICES: Array<{ category: string; folder: string }> = [
  { category: 'invoice', folder: 'Invoices' },
  { category: 'receipt', folder: 'Receipts' },
  { category: 'contract', folder: 'Contracts' },
  { category: 'report', folder: 'Reports' },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuplicateReason(
  reason: DriveDuplicateGroup['matchReason']
): string {
  switch (reason) {
    case 'exact_file_id':
      return 'Exact File ID / Shortcut target';
    case 'sha256_checksum':
      return 'Identical SHA-256 checksum';
    case 'md5_checksum':
      return 'Identical MD5 checksum';
    case 'size_and_normalized_name':
      return 'Exact file size & normalized name';
    case 'similar_name':
      return 'Copy naming pattern';
  }
}

export function DrivePlannedOperationsList({
  operations,
  classifications,
  title = 'Planned Drive moves & renames (preview)',
  executionId,
  canResolveClarifications = false,
  busyClarification = false,
  onSubmitDriveDecisions,
}: {
  operations: DrivePlannedOperation[];
  classifications?: DriveDocumentClassification[];
  title?: string;
  executionId?: string;
  canResolveClarifications?: boolean;
  busyClarification?: boolean;
  onSubmitDriveDecisions?: (
    executionId: string,
    decisions: DriveDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
}) {
  const [showAll, setShowAll] = React.useState(false);
  const [draftChoices, setDraftChoices] = React.useState<
    Record<
      string,
      { action: 'assign' | 'skip'; category: string; targetFolder: string }
    >
  >({});

  const clarificationOps = React.useMemo(
    () => operations.filter((op) => op.actionKind === 'needs_clarification'),
    [operations]
  );

  const getEffectiveDraftChoice = (
    op: DrivePlannedOperation
  ): { action: 'assign' | 'skip'; category: string; targetFolder: string } => {
    const existing = draftChoices[op.fileId];
    if (existing) return existing;
    const defaultCat =
      op.userSelectedCategory || op.candidateCategories?.[0] || 'invoice';
    const presetMatch = DEFAULT_FOLDER_CHOICES.find(
      (d) => d.category === defaultCat
    );
    return {
      action: op.userDecision === 'skip' ? 'skip' : 'assign',
      category: defaultCat,
      targetFolder:
        op.userSelectedFolder ||
        presetMatch?.folder ||
        `${defaultCat.charAt(0).toUpperCase()}${defaultCat.slice(1)}s`,
    };
  };

  if (!operations || operations.length === 0) return null;

  const classificationMap = new Map(
    (classifications ?? []).map((c) => [c.fileId, c])
  );
  const visibleOps = showAll ? operations : operations.slice(0, 8);
  const actionableCount = operations.filter(
    (op) =>
      op.actionKind === 'move' ||
      op.actionKind === 'rename' ||
      op.actionKind === 'move_and_rename'
  ).length;
  const restrictedCount = operations.filter(
    (op) => op.actionKind === 'skip_permission'
  ).length;
  const duplicateCount = operations.filter(
    (op) => op.actionKind === 'skip_duplicate'
  ).length;
  const uncertainCount = clarificationOps.length;

  const interactiveClarification =
    Boolean(executionId) &&
    Boolean(onSubmitDriveDecisions) &&
    canResolveClarifications &&
    uncertainCount > 0;

  const buildSubmissionPayload = (): DriveDecisionSubmissionItem[] => {
    const items: DriveDecisionSubmissionItem[] = [];
    for (const op of clarificationOps) {
      const draft = getEffectiveDraftChoice(op);
      if (draft.action === 'skip') {
        items.push({ fileId: op.fileId, action: 'skip' });
        continue;
      }
      const folder = draft.targetFolder.trim();
      if (!folder) continue;
      items.push({
        fileId: op.fileId,
        action: 'assign',
        category: draft.category.trim() || undefined,
        targetFolder: folder,
      });
    }
    return items;
  };

  const readyClarificationsCount = buildSubmissionPayload().length;

  return (
    <div className="rounded-lg border border-border bg-canvas/70 p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          <FolderInput className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
          <span>{title}</span>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-ink-muted">
          {actionableCount} ready
          {uncertainCount > 0 ? ` · ${uncertainCount} uncertain` : ''}
          {duplicateCount > 0 ? ` · ${duplicateCount} duplicate skipped` : ''}
          {restrictedCount > 0 ? ` · ${restrictedCount} permission skipped` : ''}
        </span>
      </div>

      <div className="divide-y divide-border rounded-md border border-border bg-surface overflow-hidden">
        {visibleOps.map((op) => {
          const isPermissionSkipped = op.actionKind === 'skip_permission';
          const isDuplicateSkipped = op.actionKind === 'skip_duplicate';
          const isUncertain = op.actionKind === 'needs_clarification';
          const isNoop = op.actionKind === 'noop';
          const willRename = op.proposedName !== op.currentName;
          const cls = classificationMap.get(op.fileId);
          const categoryLabel =
            op.classificationCategory || cls?.documentCategory;
          const confPct =
            typeof (op.confidenceScore ?? cls?.confidenceScore) === 'number'
              ? Math.round(
                  (op.confidenceScore ?? cls?.confidenceScore ?? 0) * 100
                )
              : null;
          const draft = isUncertain ? getEffectiveDraftChoice(op) : undefined;

          return (
            <div key={op.fileId} className="px-3 py-2.5 space-y-1.5 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span className="font-semibold text-ink break-all">
                    {op.currentName}
                  </span>
                  {!isPermissionSkipped &&
                    !isDuplicateSkipped &&
                    !isUncertain &&
                    willRename && (
                      <>
                        <ArrowRight
                          className="h-3 w-3 text-accent shrink-0"
                          aria-hidden="true"
                        />
                        <span className="font-semibold text-sage break-all">
                          {op.proposedName}
                        </span>
                      </>
                    )}
                </div>

                <div className="flex items-center gap-2 shrink-0 text-[11px] font-semibold">
                  {op.sharedDriveName && (
                    <span className="text-ink-muted font-normal">
                      {op.sharedDriveName} ·
                    </span>
                  )}
                  <span
                    className={cn(
                      'inline-flex items-center gap-1',
                      isUncertain
                        ? 'text-accent'
                        : isDuplicateSkipped || isPermissionSkipped
                          ? 'text-danger'
                          : isNoop
                            ? 'text-ink-muted'
                            : op.ownedByMe
                              ? 'text-sage'
                              : 'text-ink-secondary'
                    )}
                  >
                    {isPermissionSkipped && (
                      <Lock className="h-3 w-3" aria-hidden="true" />
                    )}
                    {isDuplicateSkipped && (
                      <CopyCheck className="h-3 w-3" aria-hidden="true" />
                    )}
                    {isUncertain && (
                      <HelpCircle className="h-3 w-3" aria-hidden="true" />
                    )}
                    {isUncertain
                      ? 'Needs folder choice'
                      : isDuplicateSkipped
                        ? 'Duplicate skipped'
                        : isPermissionSkipped
                          ? 'Permission restricted'
                          : isNoop
                            ? 'No move needed'
                            : op.ownedByMe
                              ? 'Owned by you'
                              : 'Shared editable'}
                  </span>
                </div>
              </div>

              {(categoryLabel || op.documentSummary || cls?.summary) && (
                <p className="text-[11px] text-ink-secondary leading-snug">
                  {categoryLabel && (
                    <span className="font-semibold capitalize text-ink">
                      {categoryLabel === 'uncertain'
                        ? 'Uncertain type'
                        : categoryLabel}
                    </span>
                  )}
                  {confPct !== null && (
                    <span className="font-mono tabular-nums text-ink-muted">
                      {categoryLabel ? ` · ${confPct}% confidence` : `${confPct}% confidence`}
                    </span>
                  )}
                  {(op.documentSummary || cls?.summary) && (
                    <span>
                      {(categoryLabel || confPct !== null ? ' · ' : '') +
                        (op.documentSummary || cls?.summary)}
                    </span>
                  )}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
                <span>
                  {op.targetFolderName
                    ? `Target folder: ${op.targetFolderName}`
                    : isUncertain
                      ? 'Awaiting your destination folder selection'
                      : 'Keep current folder'}
                  {op.matchedRule ? ` · ${op.matchedRule}` : ''}
                </span>
                {(() => {
                  const safeUrl = sanitizeExternalHttpsUrl(op.webViewLink);
                  return safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                    >
                      <span>Open</span>
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  ) : null;
                })()}
              </div>

              {op.skipReason && (
                <p
                  className={cn(
                    'text-[11px] font-medium',
                    isDuplicateSkipped || isPermissionSkipped
                      ? 'text-danger'
                      : 'text-accent'
                  )}
                >
                  {op.skipReason}
                </p>
              )}

              {isUncertain && interactiveClarification && draft && (
                <div className="mt-1.5 rounded-md border border-border bg-canvas/80 p-2.5 space-y-2">
                  <p className="text-[11px] font-semibold text-ink">
                    Where should FlowPilot file this document?
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-[auto_1fr_1fr] gap-2 items-center">
                    <select
                      aria-label={`Action for ${op.currentName}`}
                      value={draft.action}
                      onChange={(e) => {
                        const action =
                          e.target.value === 'skip' ? 'skip' : 'assign';
                        setDraftChoices((prev) => ({
                          ...prev,
                          [op.fileId]: { ...draft, action },
                        }));
                      }}
                      className="min-h-[34px] rounded border border-border-strong bg-surface px-2 text-[12px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <option value="assign">Move to folder</option>
                      <option value="skip">Leave where it is</option>
                    </select>

                    {draft.action === 'assign' && (
                      <>
                        <select
                          aria-label={`Category for ${op.currentName}`}
                          value={draft.category}
                          onChange={(e) => {
                            const cat = e.target.value;
                            const preset = DEFAULT_FOLDER_CHOICES.find(
                              (d) => d.category === cat
                            );
                            setDraftChoices((prev) => ({
                              ...prev,
                              [op.fileId]: {
                                ...draft,
                                category: cat,
                                targetFolder:
                                  preset?.folder ||
                                  `${cat.charAt(0).toUpperCase()}${cat.slice(1)}s`,
                              },
                            }));
                          }}
                          className="min-h-[34px] rounded border border-border-strong bg-surface px-2 text-[12px] capitalize text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {Array.from(
                            new Set([
                              ...(op.candidateCategories ?? []),
                              ...DEFAULT_FOLDER_CHOICES.map((d) => d.category),
                            ])
                          ).map((cat) => (
                            <option key={cat} value={cat}>
                              {cat}
                            </option>
                          ))}
                        </select>

                        <input
                          type="text"
                          aria-label={`Destination folder for ${op.currentName}`}
                          placeholder="Folder path (e.g. Invoices)"
                          value={draft.targetFolder}
                          onChange={(e) =>
                            setDraftChoices((prev) => ({
                              ...prev,
                              [op.fileId]: {
                                ...draft,
                                targetFolder: e.target.value,
                              },
                            }))
                          }
                          className="min-h-[34px] rounded border border-border-strong bg-surface px-2.5 text-[12px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        />
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {interactiveClarification && executionId && onSubmitDriveDecisions && (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyClarification || readyClarificationsCount === 0}
            onClick={() =>
              onSubmitDriveDecisions(
                executionId,
                buildSubmissionPayload(),
                false
              )
            }
          >
            Save folder choices
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={busyClarification}
            disabled={readyClarificationsCount === 0}
            leftIcon={<Check className="h-3.5 w-3.5" />}
            onClick={() =>
              onSubmitDriveDecisions(
                executionId,
                buildSubmissionPayload(),
                true
              )
            }
          >
            Save choices &amp; apply moves
          </Button>
        </div>
      )}

      {operations.length > 8 && (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="inline-flex min-h-[44px] sm:min-h-[32px] items-center px-1 text-[12px] font-semibold text-accent hover:underline active:scale-[0.97] touch-manipulation cursor-pointer"
        >
          {showAll
            ? 'Show fewer planned items'
            : `Show all ${operations.length} planned items`}
        </button>
      )}
    </div>
  );
}

export function DriveExecutionReportSection({
  driveReport,
  drivePreview,
  driveClassifications,
  executionId,
  canResolveClarifications = false,
  busyClarification = false,
  onSubmitDriveDecisions,
}: {
  driveReport?: DriveReportSummary;
  drivePreview?: DrivePlannedOperation[];
  driveClassifications?: DriveDocumentClassification[];
  executionId?: string;
  canResolveClarifications?: boolean;
  busyClarification?: boolean;
  onSubmitDriveDecisions?: (
    executionId: string,
    decisions: DriveDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
}) {
  const operations =
    drivePreview && drivePreview.length > 0
      ? drivePreview
      : driveReport?.plannedOperations ?? [];
  const classifications =
    driveClassifications && driveClassifications.length > 0
      ? driveClassifications
      : driveReport?.classifications ?? [];

  const hasContent =
    operations.length > 0 ||
    classifications.length > 0 ||
    Boolean(driveReport?.completionSummary) ||
    (driveReport &&
      (driveReport.searchedCount > 0 ||
        driveReport.duplicateGroups.length > 0 ||
        driveReport.oldOrUnusedFiles.length > 0 ||
        driveReport.appliedCount > 0 ||
        driveReport.permissionErrors.length > 0));

  if (!hasContent) return null;

  const topCategories = Object.entries(driveReport?.fileTypesIdentified ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  return (
    <div className="space-y-3 pt-1">
      {driveReport?.completionSummary && (
        <div className="rounded-lg border border-border bg-surface px-3 py-2.5 text-[13px] text-ink leading-relaxed flex items-start gap-2">
          <Sparkles
            className="h-4 w-4 text-accent shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <p>{driveReport.completionSummary}</p>
        </div>
      )}

      {driveReport && (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg border border-border bg-paper-muted/35 px-3 py-2 text-[12px] text-ink-secondary">
          <span>
            Files scanned:{' '}
            <strong className="font-mono tabular-nums text-ink">
              {driveReport.searchedCount}
            </strong>
          </span>
          {driveReport.sharedDrivesChecked > 0 && (
            <span>
              Shared Drives:{' '}
              <strong className="font-mono tabular-nums text-ink">
                {driveReport.sharedDrivesChecked}
              </strong>
            </span>
          )}
          {driveReport.contentReadCount > 0 && (
            <span>
              Content read:{' '}
              <strong className="font-mono tabular-nums text-ink">
                {driveReport.contentReadCount}
              </strong>
            </span>
          )}
          {(driveReport.classifiedCount ?? 0) > 0 && (
            <span>
              AI classified:{' '}
              <strong className="font-mono tabular-nums text-ink">
                {driveReport.classifiedCount}
              </strong>
            </span>
          )}
          {(driveReport.uncertainCount ?? 0) > 0 && (
            <span>
              Needs input:{' '}
              <strong className="font-mono tabular-nums text-accent">
                {driveReport.uncertainCount}
              </strong>
            </span>
          )}
          {(driveReport.duplicateSkippedCount ?? 0) > 0 && (
            <span>
              Duplicates skipped:{' '}
              <strong className="font-mono tabular-nums text-danger">
                {driveReport.duplicateSkippedCount}
              </strong>
            </span>
          )}
          {driveReport.suggestedNamesCount > 0 && (
            <span>
              Name suggestions:{' '}
              <strong className="font-mono tabular-nums text-ink">
                {driveReport.suggestedNamesCount}
              </strong>
            </span>
          )}
          {driveReport.appliedCount > 0 && (
            <span>
              Organised / renamed:{' '}
              <strong className="font-mono tabular-nums text-sage">
                {driveReport.appliedCount}
              </strong>
            </span>
          )}
          {driveReport.skippedPermissionCount > 0 && (
            <span>
              Skipped (permissions):{' '}
              <strong className="font-mono tabular-nums text-danger">
                {driveReport.skippedPermissionCount}
              </strong>
            </span>
          )}
          {topCategories.length > 0 && (
            <span className="w-full text-[11px] text-ink-muted">
              Types identified:{' '}
              {topCategories.map(([cat, count]) => `${cat} (${count})`).join(' · ')}
            </span>
          )}
        </div>
      )}

      {operations.length > 0 && (
        <DrivePlannedOperationsList
          operations={operations}
          classifications={classifications}
          executionId={executionId}
          canResolveClarifications={canResolveClarifications}
          busyClarification={busyClarification}
          onSubmitDriveDecisions={onSubmitDriveDecisions}
        />
      )}

      {driveReport && driveReport.duplicateGroups.length > 0 && (
        <div className="rounded-lg border border-border bg-canvas/70 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink">
              <CopyCheck className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>
                Potential duplicate groups ({driveReport.duplicateGroups.length})
              </span>
            </span>
            <span className="text-[11px] text-ink-muted">
              No files were deleted automatically
            </span>
          </div>
          <div className="space-y-1.5">
            {driveReport.duplicateGroups.slice(0, 6).map((group) => (
              <div
                key={group.groupId}
                className="rounded-md border border-border bg-surface px-3 py-2 text-[12px] space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-ink">
                    {formatDuplicateReason(group.matchReason)}
                  </span>
                  <span className="font-mono tabular-nums text-[11px] text-ink-muted">
                    {group.files.length} copies · {formatBytes(group.totalSizeBytes)} total
                  </span>
                </div>
                <p className="text-[11px] text-ink-secondary break-words">
                  {group.files.map((f) => f.name).join(' · ')}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {driveReport && driveReport.oldOrUnusedFiles.length > 0 && (
        <div className="rounded-lg border border-border bg-canvas/70 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink">
              <Clock className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>
                Old or unused files flagged ({driveReport.oldOrUnusedFiles.length})
              </span>
            </span>
            <span className="text-[11px] text-ink-muted">
              Flagged for review only (never deleted)
            </span>
          </div>
          <div className="divide-y divide-border rounded-md border border-border bg-surface overflow-hidden">
            {driveReport.oldOrUnusedFiles.slice(0, 6).map((file) => (
              <div
                key={file.fileId}
                className="px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[12px]"
              >
                <span className="font-medium text-ink truncate max-w-[260px]">
                  {file.name}
                </span>
                <span className="font-mono tabular-nums text-[11px] text-ink-muted">
                  {file.daysInactive}d inactive · {file.category}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {driveReport && driveReport.permissionErrors.length > 0 && (
        <div className="rounded-lg border border-accent/35 bg-accent/5 px-3 py-2 text-[12px] text-ink-secondary space-y-1">
          <div className="flex items-center gap-1.5 font-semibold text-accent">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Permission &amp; ownership notices</span>
          </div>
          <ul className="space-y-0.5 text-[11px]">
            {driveReport.permissionErrors.slice(0, 5).map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function EmailAttachmentFilingResultsSection({
  results,
}: {
  results?: GmailDriveAttachmentResult[];
}) {
  const [showAll, setShowAll] = React.useState(false);

  if (!results || results.length === 0) return null;

  const uploadedCount = results.filter((r) => r.status === 'uploaded').length;
  const skippedCount = results.filter(
    (r) => r.status === 'skipped_duplicate'
  ).length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const reusedCount = results.filter(
    (r) => r.folderResolution === 'reused' && r.status !== 'failed'
  ).length;
  const createdCount = results.filter(
    (r) => r.folderResolution === 'created' && r.status !== 'failed'
  ).length;

  const visibleResults = showAll ? results : results.slice(0, 10);

  return (
    <div className="rounded-lg border border-border bg-canvas/70 p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          <Paperclip className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
          <span>Gmail Attachment Filing Results ({results.length})</span>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-ink-muted">
          {uploadedCount} uploaded
          {reusedCount > 0 ? ` · ${reusedCount} reused folder` : ''}
          {createdCount > 0 ? ` · ${createdCount} created folder` : ''}
          {skippedCount > 0 ? ` · ${skippedCount} duplicate skipped` : ''}
          {failedCount > 0 ? ` · ${failedCount} failed` : ''}
        </span>
      </div>

      <div className="divide-y divide-border rounded-md border border-border bg-surface overflow-hidden">
        {visibleResults.map((item, index) => {
          const isUploaded = item.status === 'uploaded';
          const isSkipped = item.status === 'skipped_duplicate';
          const isFailed = item.status === 'failed';
          const isCreatedFolder = item.folderResolution === 'created';

          return (
            <div
              key={`${item.messageId}-${item.attachmentId}-${index}`}
              className="px-3 py-2.5 space-y-1.5 text-[12px]"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-semibold text-ink break-all">
                      {item.attachmentFilename}
                    </span>
                    <span className="font-mono text-[11px] text-ink-muted">
                      {item.fileType}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-secondary">
                    <Mail className="h-3 w-3 text-ink-muted shrink-0" aria-hidden="true" />
                    <span>
                      From:{' '}
                      <strong className="font-medium text-ink">
                        {item.sender}
                      </strong>
                      {item.senderEmail &&
                      item.senderEmail.toLowerCase() !==
                        item.sender.toLowerCase()
                        ? ` (${item.senderEmail})`
                        : ''}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 text-[11px] font-semibold">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1',
                      isUploaded
                        ? 'text-sage'
                        : isSkipped
                          ? 'text-ink-secondary'
                          : 'text-danger'
                    )}
                  >
                    {isUploaded && (
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {isSkipped && (
                      <CopyCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {isFailed && (
                      <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {isUploaded
                      ? 'Uploaded'
                      : isSkipped
                        ? 'Skipped (duplicate)'
                        : 'Failed'}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] pt-0.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
                  <span className="inline-flex items-center gap-1 text-ink-secondary min-w-0">
                    {isCreatedFolder ? (
                      <FolderPlus
                        className="h-3.5 w-3.5 text-accent shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <FolderCheck
                        className="h-3.5 w-3.5 text-sage shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">
                      Folder:{' '}
                      <strong className="font-medium text-ink">
                        {item.folderName}
                      </strong>
                    </span>
                    <span
                      className={cn(
                        'font-medium',
                        isCreatedFolder ? 'text-accent' : 'text-sage'
                      )}
                    >
                      ({isCreatedFolder ? 'Created' : 'Reused'})
                    </span>
                    {item.routedAsFallback && (
                      <span className="text-ink-muted">· Fallback folder</span>
                    )}
                  </span>
                </div>

                {(() => {
                  const safeUrl = sanitizeExternalHttpsUrl(item.webViewLink);
                  return safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-accent hover:underline shrink-0"
                    >
                      <span>Open in Drive</span>
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  ) : null;
                })()}
              </div>

              <p className="font-mono text-[11px] text-ink-muted break-all">
                Path: {item.folderPath}
              </p>

              {(item.errorDetail || item.reason) && (
                <p
                  className={cn(
                    'text-[11px] leading-snug',
                    isFailed ? 'font-medium text-danger' : 'text-ink-secondary'
                  )}
                >
                  {isFailed ? item.errorDetail || item.reason : item.reason}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {results.length > 10 && (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="inline-flex min-h-[44px] sm:min-h-[32px] items-center px-1 text-[12px] font-semibold text-accent hover:underline active:scale-[0.97] touch-manipulation cursor-pointer"
        >
          {showAll
            ? 'Show fewer attachment results'
            : `Show all ${results.length} attachment results`}
        </button>
      )}
    </div>
  );
}
