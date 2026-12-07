'use client';

import * as React from 'react';
import {
  ArrowRight,
  Clock,
  CopyCheck,
  ExternalLink,
  FolderInput,
  Lock,
  ShieldAlert,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type {
  DriveDuplicateGroup,
  DrivePlannedOperation,
  DriveReportSummary,
} from '@/lib/engine/types';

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
  title = 'Planned Drive moves & renames (preview)',
}: {
  operations: DrivePlannedOperation[];
  title?: string;
}) {
  const [showAll, setShowAll] = React.useState(false);

  if (!operations || operations.length === 0) return null;

  const visibleOps = showAll ? operations : operations.slice(0, 6);
  const actionableCount = operations.filter(
    (op) =>
      op.actionKind === 'move' ||
      op.actionKind === 'rename' ||
      op.actionKind === 'move_and_rename'
  ).length;
  const restrictedCount = operations.filter(
    (op) => op.actionKind === 'skip_permission'
  ).length;

  return (
    <div className="rounded-lg border border-border bg-canvas/70 p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          <FolderInput className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
          <span>{title}</span>
        </div>
        <span className="font-mono text-[11px] text-ink-muted">
          {actionableCount} change{actionableCount === 1 ? '' : 's'}
          {restrictedCount > 0 ? ` · ${restrictedCount} skipped (permissions)` : ''}
        </span>
      </div>

      <div className="divide-y divide-border rounded-md border border-border bg-surface overflow-hidden">
        {visibleOps.map((op) => {
          const isSkipped = op.actionKind === 'skip_permission';
          const willRename = op.proposedName !== op.currentName;
          return (
            <div key={op.fileId} className="px-3 py-2 space-y-1 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span className="font-semibold text-ink break-all">
                    {op.currentName}
                  </span>
                  {!isSkipped && willRename && (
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

                <div className="flex items-center gap-1.5 shrink-0">
                  {op.sharedDriveName && (
                    <span className="rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary">
                      {op.sharedDriveName}
                    </span>
                  )}
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 text-[11px] font-semibold',
                      isSkipped
                        ? 'text-accent'
                        : op.ownedByMe
                          ? 'text-sage'
                          : 'text-ink-secondary'
                    )}
                  >
                    {isSkipped && <Lock className="h-3 w-3" aria-hidden="true" />}
                    {isSkipped
                      ? 'Permission restricted'
                      : op.ownedByMe
                        ? 'Owned by you'
                        : 'Shared editable'}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
                <span>
                  {op.targetFolderName
                    ? `Target folder: ${op.targetFolderName}`
                    : 'Keep current folder'}
                  {op.matchedRule ? ` · Rule: ${op.matchedRule}` : ''}
                </span>
                {op.webViewLink && (
                  <a
                    href={op.webViewLink}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                  >
                    <span>Open</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                )}
              </div>

              {op.skipReason && (
                <p className="text-[11px] text-accent font-medium">
                  Skipped safely: {op.skipReason}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {operations.length > 6 && (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="text-[12px] font-semibold text-accent hover:underline"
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
}: {
  driveReport?: DriveReportSummary;
  drivePreview?: DrivePlannedOperation[];
}) {
  const operations =
    drivePreview && drivePreview.length > 0
      ? drivePreview
      : driveReport?.plannedOperations ?? [];

  const hasContent =
    operations.length > 0 ||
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
      {driveReport && (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg border border-border bg-paper-muted/35 px-3 py-2 text-[12px] text-ink-secondary">
          <span>
            Files scanned:{' '}
            <strong className="font-mono text-ink">{driveReport.searchedCount}</strong>
          </span>
          {driveReport.sharedDrivesChecked > 0 && (
            <span>
              Shared Drives:{' '}
              <strong className="font-mono text-ink">
                {driveReport.sharedDrivesChecked}
              </strong>
            </span>
          )}
          {driveReport.contentReadCount > 0 && (
            <span>
              Content read:{' '}
              <strong className="font-mono text-ink">
                {driveReport.contentReadCount}
              </strong>
            </span>
          )}
          {driveReport.suggestedNamesCount > 0 && (
            <span>
              Name suggestions:{' '}
              <strong className="font-mono text-ink">
                {driveReport.suggestedNamesCount}
              </strong>
            </span>
          )}
          {driveReport.appliedCount > 0 && (
            <span>
              Organised / renamed:{' '}
              <strong className="font-mono text-sage">
                {driveReport.appliedCount}
              </strong>
            </span>
          )}
          {driveReport.skippedPermissionCount > 0 && (
            <span>
              Skipped (permissions):{' '}
              <strong className="font-mono text-accent">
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
        <DrivePlannedOperationsList operations={operations} />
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
                  <span className="font-mono text-[11px] text-ink-muted">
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
                <span className="font-mono text-[11px] text-ink-muted">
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
