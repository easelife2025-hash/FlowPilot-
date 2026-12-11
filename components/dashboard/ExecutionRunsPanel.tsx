'use client';

import * as React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { CRISP_SPRING, FAST_EASE } from '@/components/ui/MotionPrimitives';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Mail,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import type {
  ActionExecutionStatus,
  BackendEngineDiagnostics,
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

function formatRelative(ms: number | undefined, nowMs: number): string {
  if (!ms) return 'Just now';
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ms).toLocaleDateString();
}

function formatElapsedCompact(startMs: number | undefined, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - (startMs ?? nowMs)) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
}

function getExecutionStatusMeta(status: EngineExecutionStatus): {
  label: string;
  toneClass: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  switch (status) {
    case 'succeeded':
      return {
        label: 'Succeeded',
        toneClass: 'text-sage',
        Icon: CheckCircle2,
      };
    case 'awaiting_approval':
      return {
        label: 'Awaiting approval',
        toneClass: 'text-accent',
        Icon: ShieldAlert,
      };
    case 'failed':
      return {
        label: 'Failed',
        toneClass: 'text-danger',
        Icon: XCircle,
      };
    case 'skipped':
      return {
        label: 'Skipped',
        toneClass: 'text-ink-muted',
        Icon: Clock,
      };
    case 'running':
      return {
        label: 'Running',
        toneClass: 'text-accent',
        Icon: RefreshCw,
      };
    default:
      return {
        label: 'Queued',
        toneClass: 'text-ink-secondary',
        Icon: Clock,
      };
  }
}

function getActionLogStatusLabel(status: ActionExecutionStatus): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'succeeded':
      return { label: 'Succeeded', toneClass: 'text-sage' };
    case 'skipped_condition':
      return { label: 'Branch skipped', toneClass: 'text-ink-muted' };
    case 'skipped_duplicate':
      return { label: 'Duplicate prevented', toneClass: 'text-sage' };
    case 'awaiting_approval':
      return { label: 'Approval required', toneClass: 'text-accent' };
    case 'failed':
      return { label: 'Failed', toneClass: 'text-danger' };
  }
}

interface BackendDiagnosticsCardProps {
  diagnostics: BackendEngineDiagnostics | null;
  queueDepth: number;
  loading: boolean;
  triggerScanning: boolean;
  onRunDueTriggers: () => void;
  onRefresh: () => void;
}

export function BackendDiagnosticsCard({
  diagnostics,
  queueDepth,
  loading,
  triggerScanning,
  onRunDueTriggers,
  onRefresh,
}: BackendDiagnosticsCardProps) {
  const [diagNowMs, setDiagNowMs] = React.useState(() => Date.now());
  const lastSyncedAtMs = diagnostics?.gmailSync?.lastSyncedAtMs;

  React.useEffect(() => {
    const syncNow = window.setTimeout(() => setDiagNowMs(Date.now()), 0);
    const interval = window.setInterval(() => setDiagNowMs(Date.now()), 30_000);
    return () => {
      window.clearTimeout(syncNow);
      window.clearInterval(interval);
    };
  }, [lastSyncedAtMs]);

  if (!diagnostics && loading) {
    return (
      <Surface tone="paper" padding="md">
        <p className="text-[13px] text-ink-secondary">
          Checking backend execution engine readiness...
        </p>
      </Surface>
    );
  }

  if (!diagnostics) return null;

  const missingOrDenied = diagnostics.services.filter(
    (s) => s.status !== 'configured'
  );

  return (
    <Surface tone="paper" padding="md" className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold text-ink">
              Backend Execution Engine
            </h3>
            <span className="font-mono text-[11px] tabular-nums text-ink-muted">
              Queue depth: {queueDepth}
            </span>
          </div>
          <p className="text-[13px] text-ink-secondary leading-relaxed">
            {diagnostics.autonomousWorkerReady
              ? 'Persistent queue, idempotency ledger, encrypted vault, and autonomous worker secret are all configured.'
              : diagnostics.interactiveExecutionReady
                ? 'Interactive server-side queue execution is ready. Configure the highlighted background settings below for headless cron automation.'
                : 'Backend execution requires the unconfigured service(s) below before workflows can persist and run reliably.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            variant="outline"
            size="sm"
            leftIcon={
              <RefreshCw
                className={cn('h-3.5 w-3.5', loading && 'animate-spin')}
              />
            }
            onClick={onRefresh}
            disabled={loading || triggerScanning}
          >
            Check engine
          </Button>
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Play className="h-3.5 w-3.5" />}
            loading={triggerScanning}
            disabled={!diagnostics.interactiveExecutionReady || triggerScanning}
            onClick={onRunDueTriggers}
          >
            Process due triggers
          </Button>
        </div>
      </div>

      {(triggerScanning || queueDepth > 0) && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-2.5 rounded-lg border border-accent/25 bg-surface-accent/55 px-3 py-2 text-[12px] text-ink-secondary"
        >
          <RefreshCw
            className="h-3.5 w-3.5 text-accent animate-spin shrink-0"
            aria-hidden="true"
          />
          <span>
            {triggerScanning
              ? 'Scanning active triggers and running matching workflows — this may take a few seconds.'
              : `Processing ${queueDepth} queued execution${queueDepth === 1 ? '' : 's'} automatically — this view refreshes every few seconds.`}
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {diagnostics.services.map((svc) => {
          const ok = svc.status === 'configured';
          return (
            <div
              key={svc.id}
              className={cn(
                'rounded-lg border p-3 space-y-1',
                ok
                  ? 'border-border bg-paper-muted/40'
                  : 'border-accent/40 bg-accent/5'
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-ink">
                  {svc.name}
                </span>
                <span
                  className={cn(
                    'text-[11px] font-semibold uppercase tracking-wide',
                    ok ? 'text-sage' : 'text-danger'
                  )}
                >
                  {svc.status === 'configured'
                    ? 'Configured'
                    : svc.status === 'permission_denied'
                      ? 'Permission required'
                      : 'Not configured'}
                </span>
              </div>
              <p className="text-[12px] text-ink-secondary leading-relaxed">
                {svc.summary}
              </p>
              {svc.remediation && (
                <p className="text-[12px] text-ink font-medium leading-relaxed pt-1">
                  Action needed: {svc.remediation}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {diagnostics.gmailSync && (
        <div className="rounded-lg border border-border bg-paper-muted/40 p-3 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Mail className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>Gmail Trigger Sync</span>
            </span>
            <span
              className={cn(
                'text-[11px] font-semibold uppercase tracking-wide',
                diagnostics.gmailSync.mode === 'push_active'
                  ? 'text-sage'
                  : 'text-ink-secondary'
              )}
            >
              {diagnostics.gmailSync.mode === 'push_active'
                ? 'Push Notifications Active'
                : 'Polling Fallback'}
            </span>
          </div>
          <p className="text-[12px] text-ink-secondary leading-relaxed">
            {diagnostics.gmailSync.summary}
          </p>
          {(diagnostics.gmailSync.lastHistoryId ||
            diagnostics.gmailSync.lastSyncedAtMs) && (
            <p className="font-mono text-[11px] text-ink-muted">
              {diagnostics.gmailSync.lastHistoryId
                ? `History cursor: ${diagnostics.gmailSync.lastHistoryId}`
                : ''}
              {diagnostics.gmailSync.lastHistoryId &&
              diagnostics.gmailSync.lastSyncedAtMs
                ? ' · '
                : ''}
              {diagnostics.gmailSync.lastSyncedAtMs
                ? `Last synced ${formatRelative(diagnostics.gmailSync.lastSyncedAtMs, diagNowMs)}`
                : ''}
            </p>
          )}
          {diagnostics.gmailSync.lastError &&
            diagnostics.gmailSync.mode !== 'push_active' && (
              <p className="text-[12px] font-medium text-danger">
                Push watch notice: {diagnostics.gmailSync.lastError}
              </p>
            )}
        </div>
      )}

      {missingOrDenied.length > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-border bg-paper-muted/60 px-3 py-2 text-[12px] text-ink-secondary">
          <AlertTriangle className="h-4 w-4 text-accent shrink-0 mt-0.5" />
          <span>
            FlowPilot never masks missing server configuration or simulates runs. Resolve any unconfigured item above so headless triggers and retries run cleanly.
          </span>
        </div>
      )}
    </Surface>
  );
}

interface ExecutionRunsPanelProps {
  executions: WorkflowExecutionRecord[];
  retryingIds: Record<string, boolean>;
  busyDecisionIds?: Record<string, boolean>;
  busyDeleteIds?: Record<string, boolean>;
  onRetryExecution: (executionId: string) => void;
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
}

export function ExecutionRunsPanel({
  executions,
  retryingIds,
  busyDecisionIds = {},
  busyDeleteIds = {},
  onRetryExecution,
  onDeleteExecution,
  onSubmitDriveDecisions,
  onSubmitSheetsDecisions,
}: ExecutionRunsPanelProps) {
  const [expandedIds, setExpandedIds] = React.useState<Record<string, boolean>>(
    {}
  );
  const [showSkippedChecks, setShowSkippedChecks] = React.useState(false);
  const prefersReducedMotion = useReducedMotion();
  const hasActiveExecutions = React.useMemo(
    () =>
      executions.some(
        (exec) => exec.status === 'running' || exec.status === 'queued'
      ),
    [executions]
  );
  const skippedExecutionsCount = React.useMemo(
    () => executions.filter((exec) => exec.status === 'skipped').length,
    [executions]
  );
  const visibleExecutions = React.useMemo(
    () =>
      showSkippedChecks
        ? executions
        : executions.filter((exec) => exec.status !== 'skipped'),
    [executions, showSkippedChecks]
  );
  const [nowMs, setNowMs] = React.useState(() => Date.now());

  React.useEffect(() => {
    const syncTimer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, 0);
    if (!hasActiveExecutions) {
      return () => window.clearTimeout(syncTimer);
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearTimeout(syncTimer);
      window.clearInterval(timer);
    };
  }, [hasActiveExecutions]);

  if (executions.length === 0) return null;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <Surface tone="paper" padding="none" className="divide-y divide-border overflow-hidden">
      <div className="px-4 sm:px-5 py-3.5 bg-paper-muted/30 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">
            Execution Queue &amp; Live Progress
          </h3>
          <p className="text-[12px] text-ink-secondary">
            Real-time backend progress, duplicate prevention, and safe step-by-step resume.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {skippedExecutionsCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowSkippedChecks((v) => !v)}
            >
              {showSkippedChecks
                ? 'Hide silent checks'
                : `Show skipped checks (${skippedExecutionsCount})`}
            </Button>
          )}
          {hasActiveExecutions && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-accent shrink-0"
            >
              <RefreshCw
                className="h-3.5 w-3.5 animate-spin shrink-0"
                aria-hidden="true"
              />
              <span>Live updates on</span>
            </span>
          )}
        </div>
      </div>

      {visibleExecutions.length === 0 && (
        <div className="px-4 sm:px-5 py-4 text-[13px] text-ink-secondary">
          No active or completed changes yet ({skippedExecutionsCount} silent duplicate or zero-match{' '}
          {skippedExecutionsCount === 1 ? 'check hidden' : 'checks hidden'}).
        </div>
      )}

      <AnimatePresence initial={false}>
      {visibleExecutions.map((exec, idx) => {
        const meta = getExecutionStatusMeta(exec.status);
        const StatusIcon = meta.Icon;
        const isExpanded = Boolean(expandedIds[exec.id]);
        const isRetrying = Boolean(retryingIds[exec.id]);
        const isDeleting = Boolean(busyDeleteIds[exec.id]);
        const isRunning = exec.status === 'running';
        const isQueued = exec.status === 'queued';
        const activeDurationText = formatElapsedCompact(
          exec.startedAtMs ?? exec.updatedAtMs,
          nowMs
        );
        const displaySummary =
          isRunning && /^queued for backend execution/i.test(exec.summary)
            ? 'Working through your files and workflow steps now — status updates automatically when done.'
            : exec.summary;

        return (
          <motion.div
            key={exec.id}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{
              ...CRISP_SPRING,
              delay: Math.min(idx * 0.025, 0.12),
            }}
            className="p-4 sm:p-5 space-y-2.5"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  {isRunning ? (
                    <motion.span
                      className="inline-flex shrink-0"
                      animate={
                        prefersReducedMotion ? undefined : { rotate: 360 }
                      }
                      transition={{
                        repeat: Infinity,
                        duration: 1.05,
                        ease: 'linear',
                      }}
                      aria-hidden="true"
                    >
                      <StatusIcon
                        className={cn('h-4 w-4 shrink-0', meta.toneClass)}
                      />
                    </motion.span>
                  ) : isQueued ? (
                    <motion.span
                      className="inline-flex shrink-0"
                      animate={
                        prefersReducedMotion
                          ? undefined
                          : { opacity: [1, 0.45, 1] }
                      }
                      transition={{
                        repeat: Infinity,
                        duration: 1.8,
                        ease: 'easeInOut',
                      }}
                      aria-hidden="true"
                    >
                      <StatusIcon
                        className={cn('h-4 w-4 shrink-0', meta.toneClass)}
                      />
                    </motion.span>
                  ) : (
                    <StatusIcon
                      className={cn('h-4 w-4 shrink-0', meta.toneClass)}
                    />
                  )}
                  <p className="text-[15px] font-semibold text-ink truncate">
                    {exec.workflowName}
                  </p>
                  <span className={cn('text-[12px] font-semibold', meta.toneClass)}>
                    {meta.label}
                  </span>
                  {(isRunning || isQueued) && (
                    <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                      · {isRunning ? 'Elapsed' : 'Waiting'} {activeDurationText}
                    </span>
                  )}
                </div>
                <p className="font-mono text-[11px] text-ink-muted break-all">
                  Execution ID: {exec.id} · Source: {exec.triggerSource} · Attempt {exec.attemptCount}/{exec.maxAttempts}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span className="font-mono text-xs tabular-nums text-ink-muted">
                  {formatRelative(exec.completedAtMs ?? exec.updatedAtMs, nowMs)}
                </span>
                {exec.retryable &&
                  (exec.status === 'failed' ||
                    exec.status === 'awaiting_approval') && (
                    <Button
                      variant="outline"
                      size="sm"
                      leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                      loading={isRetrying}
                      onClick={() => onRetryExecution(exec.id)}
                    >
                      {exec.hasCheckpoint ? 'Resume safely' : 'Retry safely'}
                    </Button>
                  )}
                <Button
                  variant="ghost"
                  size="sm"
                  rightIcon={
                    isExpanded ? (
                      <ChevronUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )
                  }
                  onClick={() => toggleExpand(exec.id)}
                >
                  {isExpanded ? 'Hide logs' : `Logs (${exec.actionLogs?.length ?? 0})`}
                </Button>
                {onDeleteExecution && !isRunning && !isQueued && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${exec.workflowName} execution log`}
                    loading={isDeleting}
                    disabled={isDeleting || isRetrying}
                    onClick={() => onDeleteExecution(exec.id)}
                    className="text-ink-muted hover:text-danger"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                )}
              </div>
            </div>

            {isRunning && (
              <div
                className="h-[3px] w-full overflow-hidden rounded-full bg-surface-accent"
                aria-hidden="true"
              >
                <motion.div
                  className="h-full w-1/3 rounded-full bg-accent"
                  initial={{ x: '-100%' }}
                  animate={
                    prefersReducedMotion
                      ? { x: '100%' }
                      : { x: ['-100%', '300%'] }
                  }
                  transition={
                    prefersReducedMotion
                      ? undefined
                      : {
                          repeat: Infinity,
                          duration: 1.5,
                          ease: 'easeInOut',
                        }
                  }
                />
              </div>
            )}

            {exec.stages && exec.stages.length > 0 && (
              <div className="rounded-lg border border-border bg-paper-muted/35 p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                    Execution progress
                  </span>
                  {exec.currentStageLabel && (
                    <span className="text-[12px] font-medium text-ink">
                      {exec.currentStageLabel}
                    </span>
                  )}
                </div>
                <ol className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  {exec.stages.map((stage) => {
                    const stageTone =
                      stage.status === 'completed'
                        ? 'text-sage'
                        : stage.status === 'failed'
                          ? 'text-danger'
                          : stage.status === 'in_progress'
                            ? 'text-accent'
                            : 'text-ink-muted';
                    return (
                      <motion.li
                        key={stage.stageKey}
                        initial={{ opacity: 0.7, scale: 0.96 }}
                        animate={{ opacity: 1, scale: 1 }}
                        transition={CRISP_SPRING}
                        className="inline-flex items-center gap-1.5 text-[12px]"
                        title={stage.detail || stage.label}
                      >
                        {stage.status === 'in_progress' ? (
                          <RefreshCw
                            className={cn('h-3.5 w-3.5 animate-spin shrink-0', stageTone)}
                            aria-hidden="true"
                          />
                        ) : stage.status === 'completed' ? (
                          <CheckCircle2
                            className={cn('h-3.5 w-3.5 shrink-0', stageTone)}
                            aria-hidden="true"
                          />
                        ) : stage.status === 'failed' ? (
                          <XCircle
                            className={cn('h-3.5 w-3.5 shrink-0', stageTone)}
                            aria-hidden="true"
                          />
                        ) : (
                          <Clock
                            className={cn('h-3.5 w-3.5 shrink-0', stageTone)}
                            aria-hidden="true"
                          />
                        )}
                        <span
                          className={cn(
                            'font-medium',
                            stage.status === 'failed'
                              ? 'text-danger'
                              : stage.status === 'in_progress'
                                ? 'text-ink'
                                : 'text-ink-secondary'
                          )}
                        >
                          {stage.label}
                        </span>
                      </motion.li>
                    );
                  })}
                </ol>
              </div>
            )}

            <p className="text-[13px] text-ink-secondary leading-relaxed">
              {displaySummary}
            </p>

            {exec.status === 'failed' && exec.failedStepLabel && (
              <p className="text-[12px] font-medium text-danger">
                Failed at step: {exec.failedStepLabel}
              </p>
            )}

            {exec.hasCheckpoint &&
              (exec.status === 'failed' ||
                exec.status === 'awaiting_approval') && (
                <p className="text-[12px] font-medium text-accent">
                  Execution state preserved — resuming continues safely from the last saved step without duplicating completed work.
                </p>
              )}

            {exec.errorDetail && (
              <p className="text-[12px] font-medium text-danger">
                Error: {exec.errorDetail}
              </p>
            )}

            <EmailAttachmentFilingResultsSection
              results={exec.attachmentFilingResults}
            />

            <DriveExecutionReportSection
              driveReport={exec.driveReport}
              drivePreview={exec.drivePreview}
              driveClassifications={exec.driveClassifications}
              executionId={exec.id}
              canResolveClarifications={
                exec.status === 'awaiting_approval' || exec.status === 'failed'
              }
              busyClarification={Boolean(busyDecisionIds[exec.id])}
              onSubmitDriveDecisions={onSubmitDriveDecisions}
            />

            <SheetsExecutionPreviewSection
              executionId={exec.id}
              sheetsPreview={exec.sheetsPreview}
              sheetsSummaryReport={exec.sheetsSummaryReport}
              sheetsComparison={exec.sheetsComparison}
              canApprove={
                exec.status === 'awaiting_approval' || exec.status === 'failed'
              }
              busy={Boolean(busyDecisionIds[exec.id])}
              onSubmitSheetsDecisions={onSubmitSheetsDecisions}
            />

            <AnimatePresence initial={false}>
              {isExpanded && (
                <motion.div
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={FAST_EASE}
                  className="mt-2 rounded-lg border border-border bg-paper-muted/30 divide-y divide-border overflow-hidden"
                >
                  {!exec.actionLogs || exec.actionLogs.length === 0 ? (
                    <p className="p-3 text-[12px] text-ink-muted">
                      No action logs recorded yet for this execution.
                    </p>
                  ) : (
                    exec.actionLogs.map((log) => {
                      const logMeta = getActionLogStatusLabel(log.status);
                      return (
                        <div key={log.id} className="p-3 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[13px] font-medium text-ink">
                              Step {log.stepNumber}: {log.actionLabel}
                            </span>
                            <span
                              className={cn(
                                'text-[11px] font-semibold',
                                logMeta.toneClass
                              )}
                            >
                              {logMeta.label} ({log.durationMs}ms)
                            </span>
                          </div>
                          <p className="text-[12px] text-ink-secondary leading-relaxed">
                            {log.detail}
                          </p>
                          <p className="font-mono text-[10px] text-ink-muted break-all">
                            Key: {log.idempotencyKey}
                          </p>
                        </div>
                      );
                    })
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        );
      })}
      </AnimatePresence>
    </Surface>
  );
}
