'use client';

import * as React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { CRISP_SPRING, TouchCheckbox } from '@/components/ui/MotionPrimitives';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Eye,
  Mail,
  Pause,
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
import {
  formatCleanActivitySummary,
  formatExecutionDateTime,
} from '@/lib/engine/activity-summary';
import { formatRetryCountdownLabel } from '@/lib/engine/failure-management';
import type {
  BackendEngineDiagnostics,
  EngineExecutionStatus,
  WorkflowExecutionRecord,
} from '@/lib/engine/types';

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

      {diagnostics.schedulerStatus && (
        <div
          className={cn(
            'rounded-lg border p-3 space-y-1',
            diagnostics.schedulerStatus.enabled
              ? 'border-border bg-paper-muted/40'
              : 'border-accent/40 bg-accent/5'
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <CalendarClock className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>Persistent Workflow Scheduler</span>
            </span>
            <span
              className={cn(
                'text-[11px] font-semibold uppercase tracking-wide',
                diagnostics.schedulerStatus.enabled
                  ? 'text-sage'
                  : 'text-danger'
              )}
            >
              {diagnostics.schedulerStatus.enabled ? 'Enabled' : 'Not yet enabled'}
            </span>
          </div>
          <p className="text-[12px] font-semibold text-ink">
            {diagnostics.schedulerStatus.headline}
          </p>
          <p className="text-[12px] text-ink-secondary leading-relaxed">
            {diagnostics.schedulerStatus.detail}
          </p>
          {diagnostics.schedulerStatus.lastWorkerHeartbeatMs && (
            <p className="font-mono text-[11px] text-ink-muted">
              Last scheduler heartbeat{' '}
              {formatRelative(
                diagnostics.schedulerStatus.lastWorkerHeartbeatMs,
                diagNowMs
              )}{' '}
              ({diagnostics.schedulerStatus.lastHeartbeatMode || 'worker'})
            </p>
          )}
          {diagnostics.schedulerStatus.remediation && (
            <p className="text-[12px] text-ink font-medium leading-relaxed pt-0.5">
              Action needed: {diagnostics.schedulerStatus.remediation}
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
  selectedIds?: Record<string, boolean>;
  retryingIds?: Record<string, boolean>;
  togglingWorkflowIds?: Record<string, boolean>;
  workflowStatuses?: Record<string, 'active' | 'paused' | 'draft'>;
  statusFilter?: 'all' | 'failed' | 'succeeded';
  onStatusFilterChange?: (filter: 'all' | 'failed' | 'succeeded') => void;
  deletingHistory?: boolean;
  showSkippedChecks?: boolean;
  skippedCount?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onViewDetails: (execution: WorkflowExecutionRecord) => void;
  onRetryExecution?: (
    executionId: string,
    options?: { resumeWorkflow?: boolean }
  ) => Promise<void> | void;
  onToggleWorkflowStatus?: (workflowId: string) => Promise<void> | void;
  onToggleSelect?: (executionId: string) => void;
  onToggleSelectAll?: (selectableIds: string[]) => void;
  onDeleteSelected?: (selectedIds: string[]) => void;
  onToggleShowSkipped?: () => void;
  onLoadMore?: () => void;
}

export function ExecutionRunsPanel({
  executions,
  selectedIds = {},
  retryingIds = {},
  togglingWorkflowIds = {},
  workflowStatuses = {},
  statusFilter: controlledStatusFilter,
  onStatusFilterChange,
  deletingHistory = false,
  showSkippedChecks = false,
  skippedCount = 0,
  hasMore = false,
  loadingMore = false,
  onViewDetails,
  onRetryExecution,
  onToggleWorkflowStatus,
  onToggleSelect,
  onToggleSelectAll,
  onDeleteSelected,
  onToggleShowSkipped,
  onLoadMore,
}: ExecutionRunsPanelProps) {
  const prefersReducedMotion = useReducedMotion();
  const loadMoreSentinelRef = React.useRef<HTMLDivElement | null>(null);
  const [uncontrolledStatusFilter, setUncontrolledStatusFilter] = React.useState<
    'all' | 'failed' | 'succeeded'
  >('all');
  const statusFilter = controlledStatusFilter ?? uncontrolledStatusFilter;
  const setStatusFilter = React.useCallback(
    (next: 'all' | 'failed' | 'succeeded') => {
      if (onStatusFilterChange) {
        onStatusFilterChange(next);
      } else {
        setUncontrolledStatusFilter(next);
      }
    },
    [onStatusFilterChange]
  );

  const hasActiveExecutions = React.useMemo(
    () =>
      executions.some(
        (exec) => exec.status === 'running' || exec.status === 'queued'
      ),
    [executions]
  );

  const failedCount = React.useMemo(
    () =>
      executions.filter(
        (exec) =>
          exec.status === 'failed' ||
          (exec.status === 'queued' && Boolean(exec.failureClassification))
      ).length,
    [executions]
  );

  const visibleExecutions = React.useMemo(() => {
    const base = showSkippedChecks
      ? executions
      : executions.filter((exec) => exec.status !== 'skipped');
    if (statusFilter === 'failed') {
      return base.filter(
        (exec) =>
          exec.status === 'failed' ||
          (exec.status === 'queued' && Boolean(exec.failureClassification))
      );
    }
    if (statusFilter === 'succeeded') {
      return base.filter((exec) => exec.status === 'succeeded');
    }
    return base;
  }, [executions, showSkippedChecks, statusFilter]);

  const selectableIds = React.useMemo(
    () =>
      visibleExecutions
        .filter((e) => e.status !== 'running' && e.status !== 'queued')
        .map((e) => e.id),
    [visibleExecutions]
  );

  const checkedIds = React.useMemo(
    () => selectableIds.filter((id) => Boolean(selectedIds[id])),
    [selectableIds, selectedIds]
  );

  const allSelected =
    selectableIds.length > 0 && checkedIds.length === selectableIds.length;

  React.useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    const node = loadMoreSentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMore();
        }
      },
      { rootMargin: '160px 0px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, onLoadMore]);

  if (executions.length === 0 && !hasMore && skippedCount === 0) return null;

  return (
    <Surface
      tone="paper"
      padding="none"
      className="divide-y divide-border overflow-hidden"
    >
      {/* Clean top bar with selection controls, silent-check toggle, and active status */}
      <div className="px-4 sm:px-5 py-2.5 bg-paper-muted/30 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {onToggleSelectAll && selectableIds.length > 0 ? (
            <label className="inline-flex min-h-[44px] items-center gap-1.5 -ml-2.5 pr-2 text-[13px] font-medium text-ink cursor-pointer touch-manipulation select-none">
              <TouchCheckbox
                checked={allSelected}
                ariaLabel="Select all visible activity entries"
                onChange={() => onToggleSelectAll(selectableIds)}
              />
              <span>
                {checkedIds.length > 0
                  ? `${checkedIds.length} selected`
                  : `Recent runs (${visibleExecutions.length})`}
              </span>
            </label>
          ) : (
            <span className="py-1.5 text-[13px] font-semibold text-ink">
              Recent runs ({visibleExecutions.length})
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div
            role="tablist"
            aria-label="Filter execution runs by status"
            className="inline-flex items-center rounded-lg border border-border bg-surface p-0.5"
          >
            {(
              [
                { id: 'all', label: 'All' },
                {
                  id: 'failed',
                  label: failedCount > 0 ? `Failed (${failedCount})` : 'Failed',
                },
                { id: 'succeeded', label: 'Succeeded' },
              ] as const
            ).map((tab) => {
              const active = statusFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setStatusFilter(tab.id)}
                  className={cn(
                    'min-h-[34px] px-2.5 rounded-md text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation',
                    active
                      ? tab.id === 'failed' && failedCount > 0
                        ? 'bg-danger/10 text-danger'
                        : 'bg-paper-muted text-ink'
                      : 'text-ink-muted hover:text-ink'
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
          {checkedIds.length > 0 && onDeleteSelected && (
            <Button
              variant="outline"
              size="sm"
              leftIcon={<Trash2 className="h-3.5 w-3.5" />}
              disabled={deletingHistory}
              onClick={() => onDeleteSelected(checkedIds)}
              className="text-danger border-danger/30 hover:bg-danger/5"
            >
              Delete selected ({checkedIds.length})
            </Button>
          )}
          {onToggleShowSkipped && (skippedCount > 0 || showSkippedChecks) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onToggleShowSkipped}
            >
              {showSkippedChecks
                ? 'Hide skipped checks'
                : `Show skipped checks (${skippedCount})`}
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
        <div className="px-4 sm:px-5 py-6 text-[13px] text-ink-secondary">
          {statusFilter === 'failed'
            ? 'No failed workflow executions in this list.'
            : statusFilter === 'succeeded'
              ? 'No succeeded workflow executions in this list.'
              : `No active or completed runs in this view${
                  skippedCount > 0
                    ? ` (${skippedCount} silent background ${
                        skippedCount === 1 ? 'check hidden' : 'checks hidden'
                      }).`
                    : '.'
                }`}
        </div>
      )}

      <AnimatePresence initial={false}>
        {visibleExecutions.map((exec, idx) => {
          const meta = getExecutionStatusMeta(exec.status);
          const StatusIcon = meta.Icon;
          const isRunning = exec.status === 'running';
          const isQueued = exec.status === 'queued';
          const canSelect = Boolean(onToggleSelect) && !isRunning && !isQueued;
          const isChecked = canSelect && Boolean(selectedIds[exec.id]);
          const executedAtLabel = formatExecutionDateTime(
            exec.completedAtMs ?? exec.updatedAtMs ?? exec.queuedAtMs
          );
          const cleanSummary = formatCleanActivitySummary(exec);

          return (
            <motion.div
              key={exec.id}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{
                ...CRISP_SPRING,
                delay: Math.min(idx * 0.02, 0.1),
              }}
              className={cn(
                'px-4 sm:px-5 py-4 flex items-start gap-2.5 transition-colors hover:bg-paper-muted/20',
                isChecked && 'bg-surface-accent/25'
              )}
            >
              {canSelect && (
                <TouchCheckbox
                  checked={isChecked}
                  ariaLabel={`Select ${exec.workflowName} entry`}
                  onChange={() => onToggleSelect?.(exec.id)}
                  className="-ml-2.5 -mt-1.5"
                />
              )}

              <div className="min-w-0 flex-1 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    <h3 className="text-[15px] font-semibold text-ink truncate">
                      {exec.workflowName}
                    </h3>
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 text-[12px] font-semibold shrink-0',
                        meta.toneClass
                      )}
                    >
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
                          <StatusIcon className="h-3.5 w-3.5" />
                        </motion.span>
                      ) : (
                        <StatusIcon
                          className="h-3.5 w-3.5 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span>{meta.label}</span>
                    </span>
                  </div>

                  <p className="text-[14px] text-ink-secondary leading-snug">
                    {cleanSummary}
                  </p>

                  {exec.failureClassification && (
                    <div className="space-y-0.5">
                      <p
                        className={cn(
                          'text-[12px] font-medium leading-snug',
                          exec.status === 'queued' &&
                            exec.failureClassification.autoRetryEligible
                            ? 'text-accent'
                            : 'text-danger/90'
                        )}
                      >
                        {exec.failureClassification.label}
                        {exec.failedStepLabel
                          ? ` · Step: ${exec.failedStepLabel}`
                          : ''}
                        {exec.attemptCount && exec.maxAttempts
                          ? ` · Attempt ${exec.attemptCount}/${exec.maxAttempts}`
                          : ''}
                        {exec.status === 'queued' && exec.nextRetryAtMs
                          ? ` · ${formatRetryCountdownLabel(exec.nextRetryAtMs) ?? 'Retry queued'}`
                          : ''}
                        {(exec.workflowPausedOnFailure ||
                          workflowStatuses[exec.workflowId] === 'paused') &&
                        exec.status === 'failed'
                          ? ' · Workflow paused'
                          : ''}
                      </p>
                      {exec.status === 'failed' && (
                        <p className="text-[12px] text-ink-secondary leading-snug">
                          {exec.failureClassification.explanation}
                        </p>
                      )}
                      {exec.hasCheckpoint && (exec.stepsSucceeded ?? 0) > 0 && (
                        <p className="text-[11px] font-medium text-sage leading-snug">
                          {exec.stepsSucceeded}/{exec.stepsTotal} step
                          {exec.stepsTotal === 1 ? '' : 's'} preserved in checkpoint
                        </p>
                      )}
                    </div>
                  )}

                  <p className="font-mono text-[12px] tabular-nums text-ink-muted">
                    {executedAtLabel}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 sm:justify-end shrink-0">
                  {onToggleWorkflowStatus &&
                    workflowStatuses[exec.workflowId] &&
                    workflowStatuses[exec.workflowId] !== 'draft' &&
                    (exec.status === 'failed' ||
                      (exec.status === 'queued' &&
                        Boolean(exec.failureClassification))) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        leftIcon={
                          workflowStatuses[exec.workflowId] === 'active' ? (
                            <Pause className="h-3.5 w-3.5" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )
                        }
                        loading={Boolean(togglingWorkflowIds[exec.workflowId])}
                        disabled={
                          Boolean(togglingWorkflowIds[exec.workflowId]) ||
                          Boolean(retryingIds[exec.id])
                        }
                        onClick={() => onToggleWorkflowStatus(exec.workflowId)}
                      >
                        {workflowStatuses[exec.workflowId] === 'active'
                          ? 'Pause'
                          : 'Resume'}
                      </Button>
                    )}
                  {onRetryExecution && exec.status === 'failed' && (
                    <Button
                      variant="outline"
                      size="sm"
                      leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                      loading={Boolean(retryingIds[exec.id])}
                      disabled={Boolean(togglingWorkflowIds[exec.workflowId])}
                      onClick={() =>
                        onRetryExecution(
                          exec.id,
                          workflowStatuses[exec.workflowId] === 'paused'
                            ? { resumeWorkflow: true }
                            : undefined
                        )
                      }
                    >
                      {workflowStatuses[exec.workflowId] === 'paused'
                        ? 'Resume & retry'
                        : exec.hasCheckpoint
                          ? 'Resume safely'
                          : 'Retry'}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    leftIcon={<Eye className="h-3.5 w-3.5" />}
                    onClick={() => onViewDetails(exec)}
                  >
                    View Details
                  </Button>
                </div>
              </div>
            </motion.div>
          );
        })}
      </AnimatePresence>

      {(hasMore || loadingMore) && onLoadMore && (
        <div
          ref={loadMoreSentinelRef}
          className="px-4 sm:px-5 py-3.5 bg-paper-muted/20 flex items-center justify-center"
        >
          <Button
            variant="outline"
            size="sm"
            loading={loadingMore}
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? 'Loading older history...' : 'Load more'}
          </Button>
        </div>
      )}
    </Surface>
  );
}
