'use client';

import * as React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  CopyCheck,
  ExternalLink,
  FolderCheck,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Timer,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { MODAL_SPRING } from '@/components/ui/MotionPrimitives';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';
import { sanitizeExternalHttpsUrl } from '@/lib/assistant/types';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import Link from 'next/link';
import {
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import type { WorkflowApprovalTask } from '@/lib/automations/workflow-review';
import {
  formatCleanActivitySummary,
  formatExecutionDateTime,
  formatExecutionDuration,
  formatTriggerSourceLabel,
  resolveEffectiveExecutionStatus,
} from '@/lib/engine/activity-summary';
import {
  buildReadableExecutionTimeline,
  summarizeExecutionActionCounts,
} from '@/lib/engine/execution-timeline';
import { formatRetryCountdownLabel } from '@/lib/engine/failure-management';
import type {
  ActionExecutionStatus,
  EngineExecutionStatus,
  TimelineStepStatus,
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
      return {
        label: 'Successful',
        toneClass: 'text-sage',
        Icon: CheckCircle2,
      };
    case 'awaiting_approval':
      return {
        label: 'Waiting for approval',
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
      return { label: 'Running', toneClass: 'text-accent', Icon: Clock };
  }
}

function getTimelineStatusMeta(status: TimelineStepStatus): {
  label: string;
  toneClass: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  switch (status) {
    case 'completed':
      return { label: 'Completed', toneClass: 'text-sage', Icon: CheckCircle2 };
    case 'failed':
      return { label: 'Failed', toneClass: 'text-danger', Icon: XCircle };
    case 'awaiting_approval':
      return {
        label: 'Waiting for approval',
        toneClass: 'text-accent',
        Icon: ShieldAlert,
      };
    case 'running':
      return { label: 'In progress', toneClass: 'text-accent', Icon: RefreshCw };
    case 'skipped':
      return { label: 'Skipped', toneClass: 'text-ink-muted', Icon: Clock };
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
      return { label: 'Waiting for approval', toneClass: 'text-accent' };
    case 'failed':
      return { label: 'Failed', toneClass: 'text-danger' };
  }
}

interface ExecutionDetailModalProps {
  execution: WorkflowExecutionRecord | null;
  connections?: Partial<Record<GoogleServiceId, PublicGoogleIntegrationStatus>>;
  approvalTasks?: WorkflowApprovalTask[];
  busyTaskIds?: Record<string, boolean>;
  onDecideApprovalTask?: (
    taskId: string,
    decision: 'approved' | 'rejected'
  ) => Promise<void> | void;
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
  connections = {},
  approvalTasks = [],
  busyTaskIds = {},
  onDecideApprovalTask,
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
  const [showTechnicalLogs, setShowTechnicalLogs] = React.useState(false);

  const executionId = execution?.id ?? null;



  React.useEffect(() => {
    if (!executionId || fallbackOnly) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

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
          signal: controller.signal,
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
        if (cancelled || controller.signal.aborted) return;
        setFetchedDetail({
          id: executionId,
          error: formatUserFriendlyError(
            err,
            'Network error while loading execution details.'
          ),
          loading: false,
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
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

  const effectiveStatus: EngineExecutionStatus = record
    ? resolveEffectiveExecutionStatus(record)
    : 'queued';
  const statusMeta = record ? getStatusDisplay(effectiveStatus) : null;
  const StatusIcon = statusMeta?.Icon ?? Clock;
  const isActive =
    effectiveStatus === 'running' || effectiveStatus === 'queued';

  const matchingPendingTasks = React.useMemo(() => {
    if (!record) return [];
    const status = resolveEffectiveExecutionStatus(record);
    return approvalTasks.filter(
      (t) =>
        t.status === 'pending' &&
        (t.executionId
          ? t.executionId === record.id
          : status === 'awaiting_approval' && t.workflowId === record.workflowId)
    );
  }, [approvalTasks, record]);

  const readableTimeline = React.useMemo(() => {
    if (!record) return [];
    const status = resolveEffectiveExecutionStatus(record);
    return buildReadableExecutionTimeline(
      { ...record, status },
      { pendingApprovalTasks: matchingPendingTasks }
    );
  }, [record, matchingPendingTasks]);

  const counts = React.useMemo(() => {
    if (!record) {
      return {
        completedCount: 0,
        failedCount: 0,
        pendingApprovalCount: 0,
        skippedCount: 0,
        durationMs: null,
      };
    }
    const status = resolveEffectiveExecutionStatus(record);
    return summarizeExecutionActionCounts(
      { ...record, status },
      readableTimeline,
      matchingPendingTasks
    );
  }, [record, readableTimeline, matchingPendingTasks]);

  const durationLabel = record
    ? formatExecutionDuration(
        record.startedAtMs ?? record.queuedAtMs,
        record.completedAtMs,
        counts.durationMs ?? undefined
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

  const failedTimelineItems = React.useMemo(
    () => readableTimeline.filter((item) => item.status === 'failed'),
    [readableTimeline]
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

  const hasTechnicalDetails =
    Boolean(record?.stages?.length) ||
    Boolean(record?.actionLogs?.length) ||
    Boolean(record?.branchDecisions?.length);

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
                      effectiveStatus === 'running' && 'animate-spin'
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
                    className={cn(
                      'text-[12px] font-semibold whitespace-nowrap shrink-0',
                      statusMeta.toneClass
                    )}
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
                      <span className="inline-flex items-center gap-1">
                        <Timer className="h-3 w-3" aria-hidden="true" />
                        <span>Duration {durationLabel}</span>
                      </span>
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
                  (effectiveStatus === 'failed' ||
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
                {(effectiveStatus === 'failed' ||
                  (record.retryable &&
                    effectiveStatus === 'awaiting_approval')) && (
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
              <ErrorBoundary
                title="Could not render execution details"
                description="The execution record is still stored safely. Try reloading the report."
                onReset={() => setReloadNonce((n) => n + 1)}
              >
              {/* Connected Google Services + Summary Metrics Strip */}
              <section className="space-y-3">
                {record.services && record.services.length > 0 && (
                  <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-paper-muted/25 px-3.5 py-2.5">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted shrink-0">
                      Connected services
                    </span>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                      {record.services.map((svcId) => {
                        const conn = connections[svcId];
                        const svcName =
                          GOOGLE_INTEGRATION_BY_ID[svcId]?.name ?? svcId;
                        const statusText = conn
                          ? conn.status === 'connected'
                            ? conn.accountEmail || 'Connected'
                            : conn.status === 'expired'
                              ? 'Expired'
                              : 'Disconnected'
                          : 'Configured';
                        return (
                          <div
                            key={svcId}
                            className="inline-flex items-center gap-1.5 text-[12px]"
                          >
                            <GoogleServiceIcon
                              serviceId={svcId}
                              className="h-3.5 w-3.5 shrink-0"
                            />
                            <span className="font-semibold text-ink">
                              {svcName}
                            </span>
                            <span
                              className={cn(
                                'text-[11px]',
                                conn && conn.status !== 'connected'
                                  ? 'text-danger'
                                  : 'text-sage'
                              )}
                            >
                              ({statusText})
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 border border-border rounded-xl overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border bg-surface">
                  <div className="px-3.5 py-2.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                      Completed actions
                    </p>
                    <p className="text-[18px] font-bold text-sage tabular-nums">
                      {counts.completedCount}
                    </p>
                  </div>
                  <div className="px-3.5 py-2.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                      Failed actions
                    </p>
                    <p
                      className={cn(
                        'text-[18px] font-bold tabular-nums',
                        counts.failedCount > 0 ? 'text-danger' : 'text-ink'
                      )}
                    >
                      {counts.failedCount}
                    </p>
                  </div>
                  <div className="px-3.5 py-2.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                      Pending approvals
                    </p>
                    <p
                      className={cn(
                        'text-[18px] font-bold tabular-nums',
                        counts.pendingApprovalCount > 0
                          ? 'text-accent'
                          : 'text-ink'
                      )}
                    >
                      {counts.pendingApprovalCount}
                    </p>
                  </div>
                  <div className="px-3.5 py-2.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                      Execution duration
                    </p>
                    <p className="text-[18px] font-bold text-ink tabular-nums">
                      {durationLabel || (isActive ? 'Running' : '—')}
                    </p>
                  </div>
                </div>
              </section>

              {/* Outcome Summary */}
              <section className="space-y-1.5">
                <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                  Outcome summary
                </h3>
                <p className="text-[14px] text-ink leading-relaxed">
                  {formatCleanActivitySummary({
                    ...record,
                    status: effectiveStatus,
                  })}
                </p>
                {record.hasCheckpoint &&
                  (effectiveStatus === 'failed' ||
                    effectiveStatus === 'awaiting_approval') && (
                    <p className="text-[12px] font-medium text-sage pt-0.5">
                      Progress saved ({record.stepsSucceeded} of{' '}
                      {record.stepsTotal} step
                      {record.stepsTotal === 1 ? '' : 's'} preserved) — resuming
                      continues from the checkpoint and verifies irreversible
                      actions so completed steps never repeat.
                    </p>
                  )}
                {(record.workflowPausedOnFailure ||
                  workflowStatus === 'paused') &&
                  effectiveStatus === 'failed' && (
                    <p className="text-[12px] font-medium text-danger pt-0.5">
                      Workflow paused automatically to prevent repeated permanent
                      failures. Resolve the issue below and click Resume &amp;
                      retry safely.
                    </p>
                  )}
              </section>

              {loadingDetail && (
                <div className="rounded-xl border border-border bg-paper-muted/30 p-4 flex items-center gap-2.5 text-[13px] text-ink-secondary">
                  <RefreshCw
                    className="h-4 w-4 animate-spin text-accent shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    Loading full execution report, timeline, and file details...
                  </span>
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

              {/* Primary Human-Readable Execution Timeline */}
              {readableTimeline.length > 0 && (
                <section className="space-y-2.5">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-muted">
                    Execution timeline ({readableTimeline.length})
                  </h3>
                  <ol className="rounded-xl border border-border bg-paper-muted/20 divide-y divide-border overflow-hidden">
                    {readableTimeline.map((entry) => {
                      const stepMeta = getTimelineStatusMeta(entry.status);
                      const StepIcon = stepMeta.Icon;
                      return (
                        <li
                          key={entry.id}
                          className="px-4 py-3 flex items-start justify-between gap-3"
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            <StepIcon
                              className={cn(
                                'h-4 w-4 mt-0.5 shrink-0',
                                stepMeta.toneClass,
                                entry.status === 'running' && 'animate-spin'
                              )}
                              aria-hidden="true"
                            />
                            <div className="min-w-0 space-y-0.5">
                              <p
                                className={cn(
                                  'text-[14px] font-medium leading-snug',
                                  entry.status === 'failed'
                                    ? 'text-danger'
                                    : entry.status === 'awaiting_approval'
                                      ? 'text-accent'
                                      : 'text-ink'
                                )}
                              >
                                {entry.title}
                              </p>
                              {entry.detail && (
                                <p className="text-[12px] text-ink-secondary leading-snug break-words">
                                  {entry.detail}
                                </p>
                              )}
                            </div>
                          </div>
                          <div className="flex flex-col items-end gap-0.5 shrink-0">
                            <span
                              className={cn(
                                'text-[11px] font-semibold whitespace-nowrap',
                                stepMeta.toneClass
                              )}
                            >
                              {stepMeta.label}
                            </span>
                            {typeof entry.timestampMs === 'number' && (
                              <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                                {new Date(entry.timestampMs).toLocaleTimeString(
                                  'en-US',
                                  {
                                    hour: 'numeric',
                                    minute: '2-digit',
                                    second: '2-digit',
                                  }
                                )}
                              </span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              )}

              {/* Pending Approval Tasks (Inline Approve / Decline) */}
              {matchingPendingTasks.length > 0 && (
                <section className="space-y-2.5">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wide text-accent">
                    Pending approvals ({matchingPendingTasks.length})
                  </h3>
                  <div className="rounded-xl border border-accent/35 bg-surface-accent/40 divide-y divide-accent/20 overflow-hidden">
                    {matchingPendingTasks.map((task) => {
                      const taskBusy = Boolean(busyTaskIds[task.id]);
                      return (
                        <div
                          key={task.id}
                          className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2">
                              <GoogleServiceIcon
                                serviceId={task.serviceId}
                                className="h-4 w-4 shrink-0"
                              />
                              <p className="text-[13px] font-semibold text-ink">
                                {task.actionLabel}
                              </p>
                            </div>
                            <p className="text-[12px] text-ink-secondary leading-snug">
                              {task.summary}
                            </p>
                            <p className="text-[11px] text-ink-muted">
                              Target: {task.targetResource}
                            </p>
                          </div>
                          {onDecideApprovalTask && (
                            <div className="flex items-center gap-2 shrink-0">
                              <Button
                                variant="outline"
                                size="sm"
                                leftIcon={<XCircle className="h-3.5 w-3.5" />}
                                disabled={taskBusy}
                                onClick={() =>
                                  onDecideApprovalTask(task.id, 'rejected')
                                }
                              >
                                Decline
                              </Button>
                              <Button
                                variant="primary"
                                size="sm"
                                leftIcon={<Check className="h-3.5 w-3.5" />}
                                loading={taskBusy}
                                onClick={() =>
                                  onDecideApprovalTask(task.id, 'approved')
                                }
                              >
                                Approve
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Failed Actions & Recovery Diagnostics */}
              {(record.failureClassification ||
                record.errorDetail ||
                record.failedStepLabel ||
                failedActionErrors.length > 0 ||
                failedTimelineItems.length > 0 ||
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
                      <AlertCircle
                        className="h-4 w-4 shrink-0"
                        aria-hidden="true"
                      />
                      <span>
                        {record.failureClassification?.label ||
                          'Failed actions & errors'}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                      Attempt {record.attemptCount ?? 1} of{' '}
                      {record.maxAttempts ?? 1}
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
                    <p className="rounded-lg border border-border bg-surface px-3 py-2 text-[12px] text-danger leading-relaxed break-words">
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
                          +{duplicateAttachmentItems.length - 10} more listed
                          below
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
                            {item.invoiceNumber
                              ? ` · #${item.invoiceNumber}`
                              : ''}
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
                      Files &amp; Google Drive folders (
                      {record.savedDriveFiles.length})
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
                          {(() => {
                            const safeUrl = sanitizeExternalHttpsUrl(file.webViewLink);
                            return safeUrl ? (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline shrink-0"
                              >
                                <span>Open in Drive</span>
                                <ExternalLink
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              </a>
                            ) : null;
                          })()}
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
                      effectiveStatus === 'awaiting_approval' ||
                      effectiveStatus === 'failed'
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
                      effectiveStatus === 'awaiting_approval' ||
                      effectiveStatus === 'failed'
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
                      effectiveStatus === 'awaiting_approval' ||
                      effectiveStatus === 'failed'
                    }
                    busy={busyDecision}
                    onSubmitCalendarDecisions={onSubmitCalendarDecisions}
                  />
                </section>
              )}

              {/* Collapsible Technical Logs & Reference (Secondary UI) */}
              <section className="border-t border-border pt-3 space-y-3">
                <button
                  type="button"
                  onClick={() => setShowTechnicalLogs((v) => !v)}
                  className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink-muted hover:text-ink transition-colors cursor-pointer"
                  aria-expanded={showTechnicalLogs}
                >
                  {showTechnicalLogs ? (
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {showTechnicalLogs
                      ? 'Hide technical logs & raw step details'
                      : 'Show technical logs & raw step details'}
                  </span>
                </button>

                {showTechnicalLogs && (
                  <div className="space-y-4">
                    {record.actionLogs && record.actionLogs.length > 0 && (
                      <div className="space-y-2">
                        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                          Raw action logs ({record.actionLogs.length})
                        </h4>
                        <div className="rounded-xl border border-border bg-paper-muted/25 divide-y divide-border overflow-hidden">
                          {record.actionLogs.map((log) => {
                            const logMeta = getActionLogStatusMeta(log.status);
                            return (
                              <div key={log.id} className="p-3 space-y-1">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-[12px] font-semibold text-ink">
                                    Step {log.stepNumber}: {log.actionLabel} (
                                    {log.actionType})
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
                      </div>
                    )}

                    {record.branchDecisions &&
                      record.branchDecisions.length > 0 && (
                        <div className="space-y-2">
                          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                            Condition checks
                          </h4>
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
                                      </p>
                                    )}
                                  </div>
                                  <span className="font-semibold text-ink-secondary shrink-0">
                                    {outcomeLabel}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                    {!hasTechnicalDetails && (
                      <p className="text-[12px] text-ink-muted">
                        No low-level diagnostic records attached to this run.
                      </p>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-ink-muted">
                      <span>Execution ID: {record.id}</span>
                      <span>
                        Attempt {record.attemptCount ?? 1}/
                        {record.maxAttempts ?? 1} · {record.tasksProcessed ?? 0}{' '}
                        {(record.tasksProcessed ?? 0) === 1 ? 'item' : 'items'}{' '}
                        processed
                      </span>
                    </div>
                  </div>
                )}
              </section>
              </ErrorBoundary>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
