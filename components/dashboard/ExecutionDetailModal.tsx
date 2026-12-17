'use client';

import * as React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  CopyCheck,
  ExternalLink,
  FolderCheck,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { MODAL_SPRING } from '@/components/ui/MotionPrimitives';
import Link from 'next/link';
import {
  formatExecutionDateTime,
  formatExecutionDuration,
  formatTriggerSourceLabel,
} from '@/lib/engine/activity-summary';
import { formatRetryCountdownLabel } from '@/lib/engine/failure-management';
import type {
  ActionExecutionStatus,
  EngineExecutionStatus,
  WorkflowExecutionRecord,
} from '@/lib/engine/types';
import {
  DriveExecutionReportSection,
  EmailAttachmentFilingResultsSection,
  type DriveDecisionSubmissionItem,
} from './DriveExecutionPreview';
import {
  SheetsExecutionPreviewSection,
  type SheetsDecisionSubmissionItem,
} from './SheetsExecutionPreview';
import {
  CalendarExecutionPreviewSection,
  type CalendarDecisionExtraPayload,
  type CalendarDecisionSubmissionItem,
} from './CalendarExecutionPreview';

function getStatusDisplay(status: EngineExecutionStatus): {
  label: string;
  toneClass: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  switch (status) {
    case 'succeeded':
      return { label: 'Succeeded', toneClass: 'text-sage', Icon: CheckCircle2 };
    case 'awaiting_approval':
      return {
        label: 'Awaiting approval',
        toneClass: 'text-accent',
        Icon: ShieldAlert,
      };
    case 'failed':
      return { label: 'Failed', toneClass: 'text-danger', Icon: XCircle };
    case 'skipped':
      return { label: 'Skipped', toneClass: 'text-ink-muted', Icon: Clock };
    case 'running':
      return { label: 'Running', toneClass: 'text-accent', Icon: RefreshCw };
    default:
      return { label: 'Queued', toneClass: 'text-ink-secondary', Icon: Clock };
  }
}

function getActionLogStatusMeta(status: ActionExecutionStatus): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'succeeded':
      return { label: 'Succeeded', toneClass: 'text-sage' };
    case 'skipped_condition':
      return { label: 'Condition skipped', toneClass: 'text-ink-muted' };
    case 'skipped_duplicate':
      return { label: 'Duplicate skipped', toneClass: 'text-sage' };
    case 'awaiting_approval':
      return { label: 'Awaiting approval', toneClass: 'text-accent' };
    case 'failed':
      return { label: 'Failed', toneClass: 'text-danger' };
  }
}

interface ExecutionDetailModalProps {
  execution: WorkflowExecutionRecord | null;
  fallbackOnly?: boolean;
  retrying?: boolean;
  busyDecision?: boolean;
  busyDelete?: boolean;
  workflowStatus?: 'active' | 'paused' | 'draft';
  togglingWorkflow?: boolean;
  onToggleWorkflowStatus?: (workflowId: string) => Promise<void> | void;
  onClose: () => void;
  onRetryExecution: (
    executionId: string,
    options?: { resumeWorkflow?: boolean }
  ) => Promise<void> | void;
  onDeleteExecution?: (executionId: string) => void;
  onSubmitDriveDecisions?: (
    executionId: string,
    decisions: DriveDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
  onSubmitSheetsDecisions?: (
    executionId: string,
    decisions: SheetsDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
  onSubmitCalendarDecisions?: (
    executionId: string,
    decisions: CalendarDecisionSubmissionItem[],
    approveAndResume: boolean,
    extra?: CalendarDecisionExtraPayload
  ) => Promise<void> | void;
  onAcceptStructureBaseline?: (
    workflowId: string,
    sheetTab?: string,
    spreadsheetId?: string
  ) => Promise<void> | void;
}

export function ExecutionDetailModal({
  execution,
  fallbackOnly = false,
  retrying = false,
  busyDecision = false,
  busyDelete = false,
  workflowStatus,
  togglingWorkflow = false,
  onToggleWorkflowStatus,
  onClose,
  onRetryExecution,
  onDeleteExecution,
  onSubmitDriveDecisions,
  onSubmitSheetsDecisions,
  onSubmitCalendarDecisions,
  onAcceptStructureBaseline,
}: ExecutionDetailModalProps) {
  const [fetchedDetail, setFetchedDetail] = React.useState<{
    id: string;
    record?: WorkflowExecutionRecord;
    error?: string | null;
    loading: boolean;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = React.useState(0);

  const executionId = execution?.id ?? null;

  React.useEffect(() => {
    if (!executionId || fallbackOnly) {
      return;
    }

    let cancelled = false;

    Promise.resolve()
      .then(() => {
        if (cancelled) return null;
        setFetchedDetail((prev) => ({
          id: executionId,
          record: prev?.id === executionId ? prev.record : undefined,
          error: null,
          loading: true,
        }));
        return fetch(`/api/engine/executions/${encodeURIComponent(executionId)}`, {
          cache: 'no-store',
        });
      })
      .then(async (res) => {
        if (!res || cancelled) return;
        const data = (await res.json().catch(() => ({}))) as {
          execution?: WorkflowExecutionRecord;
          error?: string;
        };
        if (cancelled) return;
        if (res.ok && data.execution) {
          setFetchedDetail({
            id: executionId,
            record: data.execution,
            error: null,
            loading: false,
          });
        } else if (res.status === 404) {
          setFetchedDetail({
            id: executionId,
            error: null,
            loading: false,
          });
        } else {
          setFetchedDetail({
            id: executionId,
            error: data.error || 'Could not load full execution report.',
            loading: false,
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setFetchedDetail({
            id: executionId,
            error:
              err instanceof Error
                ? err.message
                : 'Network error while loading execution details.',
            loading: false,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [executionId, fallbackOnly, reloadNonce]);

  React.useEffect(() => {
    if (!executionId) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [executionId, onClose]);

  const activeFetched =
    executionId && !fallbackOnly && fetchedDetail?.id === executionId
      ? fetchedDetail
      : null;
  const record = activeFetched?.record ?? execution;
  const loadingDetail = activeFetched?.loading ?? false;
  const detailError = activeFetched?.error ?? null;
  const isOpen = Boolean(record);

  const statusMeta = record ? getStatusDisplay(record.status) : null;
  const StatusIcon = statusMeta?.Icon ?? Clock;
  const isActive =
    record?.status === 'running' || record?.status === 'queued';
  const durationLabel = record
    ? formatExecutionDuration(
        record.startedAtMs ?? record.queuedAtMs,
        record.completedAtMs
      )
    : null;
  const executedAtLabel = record
    ? formatExecutionDateTime(
        record.completedAtMs ?? record.updatedAtMs ?? record.queuedAtMs
      )
    : '';

  const duplicateAttachmentItems = React.useMemo(
    () =>
      (record?.attachmentFilingResults ?? []).filter(
        (r) => r.status === 'skipped_duplicate'
      ),
    [record?.attachmentFilingResults]
  );

  const failedActionErrors = React.useMemo(
    () =>
      (record?.actionLogs ?? []).filter(
        (l) => l.status === 'failed' || Boolean(l.error)
      ),
    [record?.actionLogs]
  );

  const duplicateDriveGroups = record?.driveReport?.duplicateGroups ?? [];
  const skippedInvoiceDuplicates = record?.skippedDuplicates ?? [];
  const sheetsSkippedDuplicates =
    record?.sheetsPreview?.skippedDuplicateCount ?? 0;
  const hasDuplicatesSkipped =
    duplicateAttachmentItems.length > 0 ||
    skippedInvoiceDuplicates.length > 0 ||
    duplicateDriveGroups.length > 0 ||
    sheetsSkippedDuplicates > 0;

  return (
    <AnimatePresence>
      {isOpen && record && statusMeta && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="execution-report-title"
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            onClick={onClose}
            className="fixed inset-0 bg-ink/45 backdrop-blur-[2px]"
            aria-hidden="true"
          />

          <motion.div
            initial={{ opacity: 0, y: 20, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.98 }}
            transition={MODAL_SPRING}
            className="relative z-10 w-full max-w-3xl max-h-[90dvh] sm:max-h-[86dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-border-strong bg-surface shadow-2xl overflow-hidden"
          >
            {/* Header */}
            <header className="flex items-start justify-between gap-3 border-b border-border bg-paper-muted/40 px-4 sm:px-6 py-4 shrink-0">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusIcon
                    className={cn(
                      'h-4 w-4 shrink-0',
                      statusMeta.toneClass,
                      record.status === 'running' && 'animate-spin'
                    )}
                    aria-hidden="true"
                  />
                  <h2
                    id="execution-report-title"
                    className="text-[17px] sm:text-[18px] font-bold text-ink truncate"
                  >
                    {record.workflowName}
                  </h2>
                  <span
                    className={cn('text-[12px] font-semibold', statusMeta.toneClass)}
                  >
                    {statusMeta.label}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-ink-muted font-mono tabular-nums">
                  <span>{executedAtLabel}</span>
                  {typeof record.scheduledForMs === 'number' && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Scheduled for{' '}
                        {formatExecutionDateTime(record.scheduledForMs)}
                      </span>
                    </>
                  )}
                  {durationLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Duration {durationLabel}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="font-sans">
                    {formatTriggerSourceLabel(record.triggerSource)}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {onToggleWorkflowStatus &&
                  workflowStatus &&
                  workflowStatus !== 'draft' &&
                  (record.status === 'failed' ||
                    (record.status === 'queued' &&
                      Boolean(record.failureClassification))) && (
                    <Button
                      variant="outline"
                      size="sm"
                      loading={togglingWorkflow}
                      disabled={togglingWorkflow || retrying}
                      onClick={() => onToggleWorkflowStatus(record.workflowId)}
                    >
                      {workflowStatus === 'active'
                        ? 'Pause workflow'
                        : 'Resume workflow'}
                    </Button>
                  )}
                {(record.status === 'failed' ||
                  (record.retryable && record.status === 'awaiting_approval')) && (
                  <Button
                    variant="outline"
                    size="sm"
                    leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                    loading={retrying}
                    disabled={togglingWorkflow}
                    onClick={() =>
                      onRetryExecution(
                        record.id,
                        workflowStatus === 'paused'
                          ? { resumeWorkflow: true }
                          : undefined
                      )
                    }
                  >
                    {workflowStatus === 'paused'
                      ? 'Resume & retry safely'
                      : record.hasCheckpoint
                        ? 'Resume safely'
                        : 'Retry safely'}
                  </Button>
                )}
                {onDeleteExecution && !isActive && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${record.workflowName} execution report`}
                    loading={busyDelete}
                    disabled={busyDelete || retrying}
                    onClick={() => onDeleteExecution(record.id)}
                    className="text-ink-muted hover:text-danger"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close execution report"
                  onClick={onClose}
                  className="text-ink-muted hover:text-ink"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </header>

            {/* Scrollable Body */}
            <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-5">
              {/* Summary */}
              <section className="space-y-1.5">
                <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                  Outcome summary
                </h3>
                <p className="text-[14px] text-ink leading-relaxed">
                  {record.summary || record.shortSummary || 'Execution completed.'}
                </p>
                {record.hasCheckpoint &&
                  (record.status === 'failed' ||
                    record.status === 'awaiting_approval') && (
                    <p className="text-[12px] font-medium text-sage pt-0.5">
                      Progress saved ({record.stepsSucceeded} of{' '}
                      {record.stepsTotal} step
                      {record.stepsTotal === 1 ? '' : 's'} preserved) — resuming continues from the checkpoint and verifies irreversible actions so completed steps never repeat.
                    </p>
                  )}
                {(record.workflowPausedOnFailure ||
                  workflowStatus === 'paused') &&
                  record.status === 'failed' && (
                    <p className="text-[12px] font-medium text-danger pt-0.5">
                      Workflow paused automatically to prevent repeated permanent failures. Resolve the issue below and click Resume &amp; retry safely.
                    </p>
                  )}
              </section>

              {loadingDetail && (
                <div className="rounded-xl border border-border bg-paper-muted/30 p-4 flex items-center gap-2.5 text-[13px] text-ink-secondary">
                  <RefreshCw
                    className="h-4 w-4 animate-spin text-accent shrink-0"
                    aria-hidden="true"
                  />
                  <span>Loading full execution report, timeline, and file details...</span>
                </div>
              )}

              {detailError && (
                <div className="rounded-xl border border-danger/30 bg-danger/5 p-3.5 flex flex-wrap items-center justify-between gap-2 text-[13px] text-danger">
                  <span>{detailError}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setReloadNonce((n) => n + 1)}
                  >
                    Retry
                  </Button>
                </div>
              )}

              {/* Structured Failure Classification & Recovery Diagnostics */}
              {(record.failureClassification ||
                record.errorDetail ||
                record.failedStepLabel ||
                failedActionErrors.length > 0 ||
                (record.driveReport?.permissionErrors?.length ?? 0) > 0) && (
                <section
                  className={cn(
                    'rounded-xl border p-4 space-y-2.5',
                    record.status === 'queued' &&
                      record.failureClassification?.autoRetryEligible
                      ? 'border-accent/35 bg-surface-accent/40'
                      : 'border-danger/30 bg-danger/5'
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      className={cn(
                        'flex items-center gap-2 text-[13px] font-semibold',
                        record.status === 'queued' &&
                          record.failureClassification?.autoRetryEligible
                          ? 'text-accent'
                          : 'text-danger'
                      )}
                    >
                      <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>
                        {record.failureClassification?.label || 'Errors & notices'}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                      Attempt {record.attemptCount ?? 1} of {record.maxAttempts ?? 1}
                      {record.failureClassification
                        ? record.failureClassification.autoRetryEligible
                          ? ' · Temporary (auto-retry)'
                          : ' · Manual action needed'
                        : ''}
                    </span>
                  </div>

                  {record.failureClassification && (
                    <div className="space-y-1.5">
                      <p className="text-[13px] text-ink leading-relaxed">
                        {record.failureClassification.explanation}
                      </p>
                      <p className="text-[12px] text-ink-secondary leading-relaxed">
                        <span className="font-semibold text-ink">
                          Recommended fix:
                        </span>{' '}
                        {record.failureClassification.remediation}
                      </p>
                    </div>
                  )}

                  {record.status === 'queued' &&
                    typeof record.nextRetryAtMs === 'number' && (
                      <p className="font-mono text-[12px] font-medium text-accent">
                        {formatRetryCountdownLabel(record.nextRetryAtMs) ||
                          'Automatic retry scheduled with exponential backoff.'}
                      </p>
                    )}

                  {record.failedStepLabel && (
                    <p className="text-[12px] font-medium text-ink">
                      Failed at step: {record.failedStepLabel}
                    </p>
                  )}

                  {record.errorDetail && (
                    <p className="rounded-lg border border-border bg-surface px-3 py-2 text-[12px] font-mono text-danger leading-relaxed break-words">
                      {record.errorDetail}
                    </p>
                  )}

                  {failedActionErrors.map((log) => (
                    <p
                      key={log.id}
                      className="text-[12px] text-danger leading-snug break-words"
                    >
                      Step {log.stepNumber} ({log.actionLabel}):{' '}
                      {log.error || log.detail}
                    </p>
                  ))}

                  {record.driveReport?.permissionErrors?.map((errMsg, idx) => (
                    <p key={idx} className="text-[12px] text-ink-secondary">
                      Drive permission notice: {errMsg}
                    </p>
                  ))}

                  {(record.failureClassification?.category ===
                    'expired_authorization' ||
                    record.failureClassification?.category ===
                      'permission_denied') && (
                    <div className="pt-1">
                      <Link
                        href="/connections"
                        className="inline-flex min-h-[40px] items-center rounded-lg border border-border-strong bg-surface px-3 text-[12px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
                      >
                        Open Connected Services to reconnect
                      </Link>
                    </div>
                  )}
                </section>
              )}

              {/* Execution Timeline */}
              {record.stages && record.stages.length > 0 && (
                <section className="space-y-2.5">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Execution timeline ({record.stages.length})
                  </h3>
                  <ol className="rounded-xl border border-border bg-paper-muted/25 divide-y divide-border overflow-hidden">
                    {record.stages.map((stage, idx) => {
                      const stageTone =
                        stage.status === 'completed'
                          ? 'text-sage'
                          : stage.status === 'failed'
                            ? 'text-danger'
                            : stage.status === 'in_progress'
                              ? 'text-accent'
                              : 'text-ink-muted';
                      return (
                        <li
                          key={`${stage.stageKey}-${idx}`}
                          className="px-3.5 py-2.5 flex items-start justify-between gap-3 text-[13px]"
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            {stage.status === 'in_progress' ? (
                              <RefreshCw
                                className={cn(
                                  'h-4 w-4 mt-0.5 animate-spin shrink-0',
                                  stageTone
                                )}
                                aria-hidden="true"
                              />
                            ) : stage.status === 'completed' ? (
                              <CheckCircle2
                                className={cn('h-4 w-4 mt-0.5 shrink-0', stageTone)}
                                aria-hidden="true"
                              />
                            ) : stage.status === 'failed' ? (
                              <XCircle
                                className={cn('h-4 w-4 mt-0.5 shrink-0', stageTone)}
                                aria-hidden="true"
                              />
                            ) : (
                              <Clock
                                className={cn('h-4 w-4 mt-0.5 shrink-0', stageTone)}
                                aria-hidden="true"
                              />
                            )}
                            <div className="min-w-0 space-y-0.5">
                              <p className="font-medium text-ink">
                                {stage.label}
                              </p>
                              {stage.detail && (
                                <p className="text-[12px] text-ink-secondary leading-snug break-words">
                                  {stage.detail}
                                </p>
                              )}
                            </div>
                          </div>
                          <span className="font-mono text-[11px] tabular-nums text-ink-muted shrink-0">
                            {new Date(stage.timestampMs).toLocaleTimeString(
                              undefined,
                              {
                                hour: 'numeric',
                                minute: '2-digit',
                                second: '2-digit',
                              }
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              )}

              {/* Duplicate files skipped summary */}
              {hasDuplicatesSkipped && (
                <section className="rounded-xl border border-border bg-paper-muted/30 p-4 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                      <CopyCheck
                        className="h-4 w-4 text-sage shrink-0"
                        aria-hidden="true"
                      />
                      <span>Duplicates skipped</span>
                    </span>
                    <span className="font-mono text-[12px] tabular-nums text-ink-muted">
                      {duplicateAttachmentItems.length > 0 &&
                        `${duplicateAttachmentItems.length} attachment(s) `}
                      {skippedInvoiceDuplicates.length > 0 &&
                        `${skippedInvoiceDuplicates.length} duplicate item(s) `}
                      {duplicateDriveGroups.length > 0 &&
                        `${duplicateDriveGroups.length} Drive duplicate group(s) `}
                      {sheetsSkippedDuplicates > 0 &&
                        `${sheetsSkippedDuplicates} spreadsheet duplicate(s)`}
                    </span>
                  </div>
                  {duplicateAttachmentItems.length > 0 && (
                    <ul className="space-y-1 text-[12px] text-ink-secondary">
                      {duplicateAttachmentItems.slice(0, 10).map((item, i) => (
                        <li
                          key={`${item.attachmentId}-${i}`}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <span className="font-medium text-ink break-all">
                            {item.attachmentFilename}
                          </span>
                          <span className="font-mono text-[11px] text-ink-muted break-all">
                            {item.folderPath}
                          </span>
                        </li>
                      ))}
                      {duplicateAttachmentItems.length > 10 && (
                        <li className="text-[11px] text-ink-muted">
                          +{duplicateAttachmentItems.length - 10} more listed below
                        </li>
                      )}
                    </ul>
                  )}
                  {skippedInvoiceDuplicates.length > 0 && (
                    <ul className="space-y-1 text-[12px] text-ink-secondary">
                      {skippedInvoiceDuplicates.slice(0, 10).map((item, i) => (
                        <li
                          key={`${item.dedupeKey}-${i}`}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <span className="font-medium text-ink break-words">
                            {item.vendor || 'Duplicate item'}
                            {item.invoiceNumber ? ` · #${item.invoiceNumber}` : ''}
                          </span>
                          <span className="text-[11px] text-ink-muted break-words">
                            {item.reason}
                          </span>
                        </li>
                      ))}
                      {skippedInvoiceDuplicates.length > 10 && (
                        <li className="text-[11px] text-ink-muted">
                          +{skippedInvoiceDuplicates.length - 10} more skipped
                        </li>
                      )}
                    </ul>
                  )}
                </section>
              )}

              {/* Files & Google Drive folder paths */}
              {record.attachmentFilingResults &&
                record.attachmentFilingResults.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                      Files &amp; Google Drive folders
                    </h3>
                    <EmailAttachmentFilingResultsSection
                      results={record.attachmentFilingResults}
                    />
                  </section>
                )}

              {(!record.attachmentFilingResults ||
                record.attachmentFilingResults.length === 0) &&
                record.savedDriveFiles &&
                record.savedDriveFiles.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                      Files &amp; Google Drive folders ({record.savedDriveFiles.length})
                    </h3>
                    <div className="rounded-xl border border-border bg-paper-muted/25 divide-y divide-border overflow-hidden">
                      {record.savedDriveFiles.map((file, idx) => (
                        <div
                          key={`${file.fileId}-${idx}`}
                          className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px]"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <p className="font-semibold text-ink break-all">
                              {file.fileName}
                            </p>
                            <p className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-muted break-all">
                              <FolderCheck
                                className="h-3.5 w-3.5 text-sage shrink-0"
                                aria-hidden="true"
                              />
                              <span>My Drive / {file.folderName}</span>
                            </p>
                          </div>
                          {file.webViewLink && (
                            <a
                              href={file.webViewLink}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline shrink-0"
                            >
                              <span>Open in Drive</span>
                              <ExternalLink className="h-3 w-3" aria-hidden="true" />
                            </a>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                )}

              {(record.driveReport ||
                (record.drivePreview && record.drivePreview.length > 0) ||
                (record.driveClassifications &&
                  record.driveClassifications.length > 0)) && (
                <section className="space-y-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Google Drive organisation report
                  </h3>
                  <DriveExecutionReportSection
                    driveReport={record.driveReport}
                    drivePreview={record.drivePreview}
                    driveClassifications={record.driveClassifications}
                    executionId={record.id}
                    canResolveClarifications={
                      record.status === 'awaiting_approval' ||
                      record.status === 'failed'
                    }
                    busyClarification={busyDecision}
                    onSubmitDriveDecisions={onSubmitDriveDecisions}
                  />
                </section>
              )}

              {(record.sheetsPreview ||
                record.sheetsSummaryReport ||
                record.sheetsAutomatedReport ||
                record.sheetsStructureAlert ||
                record.sheetsComparison) && (
                <section className="space-y-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Google Sheets report
                  </h3>
                  <SheetsExecutionPreviewSection
                    executionId={record.id}
                    workflowId={record.workflowId}
                    sheetsPreview={record.sheetsPreview}
                    sheetsSummaryReport={record.sheetsSummaryReport}
                    sheetsAutomatedReport={record.sheetsAutomatedReport}
                    sheetsStructureAlert={record.sheetsStructureAlert}
                    sheetsComparison={record.sheetsComparison}
                    canApprove={
                      record.status === 'awaiting_approval' ||
                      record.status === 'failed'
                    }
                    busy={busyDecision}
                    onSubmitSheetsDecisions={onSubmitSheetsDecisions}
                    onAcceptStructureBaseline={onAcceptStructureBaseline}
                  />
                </section>
              )}

              {(record.calendarPreview || record.calendarReport) && (
                <section className="space-y-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Google Calendar schedule &amp; approvals
                  </h3>
                  <CalendarExecutionPreviewSection
                    executionId={record.id}
                    calendarPreview={record.calendarPreview}
                    calendarReport={record.calendarReport}
                    calendarUserDecisions={record.calendarUserDecisions}
                    canApprove={
                      record.status === 'awaiting_approval' ||
                      record.status === 'failed'
                    }
                    busy={busyDecision}
                    onSubmitCalendarDecisions={onSubmitCalendarDecisions}
                  />
                </section>
              )}

              {/* Actions performed */}
              {record.actionLogs && record.actionLogs.length > 0 && (
                <section className="space-y-2.5">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Actions performed ({record.actionLogs.length})
                  </h3>
                  <div className="rounded-xl border border-border bg-paper-muted/25 divide-y divide-border overflow-hidden">
                    {record.actionLogs.map((log) => {
                      const logMeta = getActionLogStatusMeta(log.status);
                      return (
                        <div key={log.id} className="p-3.5 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[13px] font-semibold text-ink">
                              Step {log.stepNumber}: {log.actionLabel}
                            </span>
                            <span
                              className={cn(
                                'text-[11px] font-semibold font-mono tabular-nums',
                                logMeta.toneClass
                              )}
                            >
                              {logMeta.label} · {log.durationMs}ms
                            </span>
                          </div>
                          <p className="text-[12px] text-ink-secondary leading-relaxed break-words">
                            {log.detail}
                          </p>
                          {log.error && (
                            <p className="text-[12px] font-medium text-danger break-words">
                              {log.error}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Conditional branch checks */}
              {record.branchDecisions && record.branchDecisions.length > 0 && (
                <section className="space-y-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Condition checks
                  </h3>
                  <ul className="rounded-xl border border-border bg-paper-muted/25 divide-y divide-border overflow-hidden text-[12px]">
                    {record.branchDecisions.map((branch, idx) => {
                      const outcomeLabel =
                        branch.branchTaken === 'paused_and_notified'
                          ? 'Paused & notified'
                          : branch.branchTaken === 'stopped'
                            ? 'Stopped'
                            : branch.branchTaken === 'approval_required'
                              ? 'Needs approval'
                              : branch.branchTaken === 'else'
                                ? 'ELSE executed'
                                : branch.shouldExecute
                                  ? 'Executed'
                                  : 'Skipped';
                      const outcomeTone =
                        branch.branchTaken === 'paused_and_notified' ||
                        branch.branchTaken === 'stopped'
                          ? 'text-danger'
                          : branch.branchTaken === 'approval_required' ||
                              branch.branchTaken === 'else'
                            ? 'text-accent'
                            : branch.shouldExecute
                              ? 'text-sage'
                              : 'text-ink-muted';

                      return (
                        <li
                          key={`${branch.stepNumber}-${branch.actionType}-${idx}`}
                          className="px-3.5 py-2.5 flex flex-wrap items-start justify-between gap-2"
                        >
                          <div className="space-y-0.5 min-w-0 flex-1">
                            <p className="text-ink-secondary">
                              <span className="font-semibold text-ink">
                                Step {branch.stepNumber}:
                              </span>{' '}
                              {branch.reason}
                            </p>
                            {branch.ruleName && (
                              <p className="text-[11px] text-ink-muted">
                                Rule: {branch.ruleName}
                                {branch.matchedClauses &&
                                branch.matchedClauses.length > 0
                                  ? ` · ${branch.matchedClauses.join(', ')}`
                                  : ''}
                              </p>
                            )}
                          </div>
                          <span className={cn('font-semibold shrink-0', outcomeTone)}>
                            {outcomeLabel}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {/* Technical reference tucked cleanly at the bottom of the report */}
              <footer className="border-t border-border pt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-ink-muted">
                <span>Execution ID: {record.id}</span>
                <span>
                  Attempt {record.attemptCount ?? 1}/{record.maxAttempts ?? 1} ·{' '}
                  {record.tasksProcessed ?? 0}{' '}
                  {(record.tasksProcessed ?? 0) === 1 ? 'item' : 'items'} processed
                </span>
              </footer>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
