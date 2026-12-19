'use client';

import * as React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { CRISP_SPRING, TouchCheckbox } from '@/components/ui/MotionPrimitives';
import {
  AlertTriangle,
  Calendar,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Clock,
  Eye,
  Filter,
  Mail,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Timer,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import type { WorkflowApprovalTask } from '@/lib/automations/workflow-review';
import {
  formatCleanActivitySummary,
  formatExecutionDateTime,
  formatExecutionDuration,
  resolveEffectiveExecutionStatus,
} from '@/lib/engine/activity-summary';
import {
  buildReadableExecutionTimeline,
  filterExecutions,
  summarizeExecutionActionCounts,
  type ActivityDateRangePreset,
  type ActivityServiceFilter,
  type ActivityStatusFilter,
} from '@/lib/engine/execution-timeline';
import { formatRetryCountdownLabel } from '@/lib/engine/failure-management';
import type {
  BackendEngineDiagnostics,
  EngineExecutionStatus,
  TimelineStepStatus,
  WorkflowExecutionRecord,
} from '@/lib/engine/types';

function formatRelative(ms: number | undefined, nowMs: number): string {
  if (!ms) return 'Just now';
  if (!nowMs || nowMs <= 0) return 'Recently';
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

function getExecutionStatusMeta(status: EngineExecutionStatus): {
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
    case 'queued':
      return {
        label: 'Queued',
        toneClass: 'text-ink-secondary',
        Icon: Clock,
      };
    default:
      return {
        label: 'Pending',
        toneClass: 'text-ink-muted',
        Icon: Clock,
      };
  }
}

function getTimelineDotMeta(status: TimelineStepStatus): {
  toneClass: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  switch (status) {
    case 'completed':
      return { toneClass: 'text-sage', Icon: CheckCircle2 };
    case 'failed':
      return { toneClass: 'text-danger', Icon: XCircle };
    case 'awaiting_approval':
      return { toneClass: 'text-accent', Icon: ShieldAlert };
    case 'running':
      return { toneClass: 'text-accent', Icon: RefreshCw };
    case 'skipped':
      return { toneClass: 'text-ink-muted', Icon: Clock };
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
  const [diagNowMs, setDiagNowMs] = React.useState(0);
  const lastSyncedAtMs = diagnostics?.gmailSync?.lastSyncedAtMs;

  React.useEffect(() => {
    const timer = window.setTimeout(() => setDiagNowMs(Date.now()), 0);
    const interval = window.setInterval(() => setDiagNowMs(Date.now()), 30_000);
    return () => {
      window.clearTimeout(timer);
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
              <CalendarClock
                className="h-3.5 w-3.5 text-accent"
                aria-hidden="true"
              />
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
              {diagnostics.schedulerStatus.enabled
                ? 'Enabled'
                : 'Not yet enabled'}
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
            FlowPilot never masks missing server configuration or simulates runs.
            Resolve any unconfigured item above so headless triggers and retries run
            cleanly.
          </span>
        </div>
      )}
    </Surface>
  );
}

interface ExecutionRunsPanelProps {
  executions: WorkflowExecutionRecord[];
  connections?: Partial<Record<GoogleServiceId, PublicGoogleIntegrationStatus>>;
  approvalTasks?: WorkflowApprovalTask[];
  selectedIds?: Record<string, boolean>;
  retryingIds?: Record<string, boolean>;
  togglingWorkflowIds?: Record<string, boolean>;
  workflowStatuses?: Record<string, 'active' | 'paused' | 'draft'>;
  statusFilter?: ActivityStatusFilter;
  onStatusFilterChange?: (filter: ActivityStatusFilter) => void;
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
  connections = {},
  approvalTasks = [],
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
  const [nowMs, setNowMs] = React.useState(0);
  const [uncontrolledStatusFilter, setUncontrolledStatusFilter] =
    React.useState<ActivityStatusFilter>('all');
  const [serviceFilter, setServiceFilter] =
    React.useState<ActivityServiceFilter>('all');
  const [datePreset, setDatePreset] =
    React.useState<ActivityDateRangePreset>('all');
  const [fromDate, setFromDate] = React.useState('');
  const [toDate, setToDate] = React.useState('');
  const [searchQuery, setSearchQuery] = React.useState('');

  React.useEffect(() => {
    const timer = window.setTimeout(() => setNowMs(Date.now()), 0);
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(id);
    };
  }, []);

  const statusFilter = controlledStatusFilter ?? uncontrolledStatusFilter;
  const setStatusFilter = React.useCallback(
    (next: ActivityStatusFilter) => {
      if (onStatusFilterChange) {
        onStatusFilterChange(next);
      } else {
        setUncontrolledStatusFilter(next);
      }
    },
    [onStatusFilterChange]
  );

  const baseExecutions = React.useMemo(
    () =>
      showSkippedChecks
        ? executions
        : executions.filter((exec) => exec.status !== 'skipped'),
    [executions, showSkippedChecks]
  );

  const statusCounts = React.useMemo(() => {
    let succeeded = 0;
    let failed = 0;
    let running = 0;
    let awaiting = 0;
    for (const exec of baseExecutions) {
      const effective = resolveEffectiveExecutionStatus(exec);
      if (effective === 'succeeded') succeeded += 1;
      else if (effective === 'failed') failed += 1;
      else if (effective === 'running' || effective === 'queued') running += 1;
      else if (effective === 'awaiting_approval') awaiting += 1;
    }
    return { succeeded, failed, running, awaiting };
  }, [baseExecutions]);

  const hasActiveExecutions = statusCounts.running > 0;

  const visibleExecutions = React.useMemo(
    () =>
      filterExecutions(baseExecutions, {
        status: statusFilter,
        service: serviceFilter,
        datePreset,
        fromDate,
        toDate,
        searchQuery,
        nowMs,
      }),
    [baseExecutions, statusFilter, serviceFilter, datePreset, fromDate, toDate, searchQuery, nowMs]
  );

  const hasActiveFilters =
    statusFilter !== 'all' ||
    serviceFilter !== 'all' ||
    datePreset !== 'all' ||
    searchQuery.trim().length > 0;

  const clearAllFilters = () => {
    setStatusFilter('all');
    setServiceFilter('all');
    setDatePreset('all');
    setFromDate('');
    setToDate('');
    setSearchQuery('');
  };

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
      {/* Status Tabs & Bulk Actions */}
      <div className="px-4 sm:px-5 py-3 bg-paper-muted/30 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {onToggleSelectAll && selectableIds.length > 0 ? (
              <label className="inline-flex min-h-[40px] items-center gap-1.5 -ml-2 pr-2 text-[13px] font-medium text-ink cursor-pointer touch-manipulation select-none">
                <TouchCheckbox
                  checked={allSelected}
                  ariaLabel="Select all visible activity entries"
                  onChange={() => onToggleSelectAll(selectableIds)}
                />
                <span className="tabular-nums">
                  {checkedIds.length > 0
                    ? `${checkedIds.length} selected`
                    : `Runs (${visibleExecutions.length})`}
                </span>
              </label>
            ) : (
              <span className="py-1 text-[13px] font-semibold text-ink tabular-nums">
                Runs ({visibleExecutions.length})
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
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
            {onToggleShowSkipped &&
              (skippedCount > 0 || showSkippedChecks) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onToggleShowSkipped}
                >
                  {showSkippedChecks
                    ? 'Hide background checks'
                    : `Show background checks (${skippedCount})`}
                </Button>
              )}
            {hasActiveExecutions && (
              <span
                role="status"
                aria-live="polite"
                className="inline-flex items-center gap-1.5 text-[12px] font-medium text-accent shrink-0 whitespace-nowrap"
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

        {/* Status Tab Bar: All | Successful | Failed | Running | Waiting for approval */}
        <div
          role="tablist"
          aria-label="Filter execution runs by status"
          className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-surface p-1 w-full sm:w-fit"
        >
          {(
            [
              { id: 'all', label: 'All', count: baseExecutions.length },
              {
                id: 'succeeded',
                label: 'Successful',
                count: statusCounts.succeeded,
              },
              { id: 'failed', label: 'Failed', count: statusCounts.failed },
              { id: 'running', label: 'Running', count: statusCounts.running },
              {
                id: 'awaiting_approval',
                label: 'Waiting for approval',
                count: statusCounts.awaiting,
              },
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
                  'min-h-[34px] px-2.5 rounded-md text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation whitespace-nowrap shrink-0 tabular-nums',
                  active
                    ? tab.id === 'failed' && statusCounts.failed > 0
                      ? 'bg-danger/10 text-danger'
                      : tab.id === 'awaiting_approval' && statusCounts.awaiting > 0
                        ? 'bg-surface-accent text-accent'
                        : tab.id === 'succeeded'
                          ? 'bg-sage/10 text-sage'
                          : 'bg-paper-muted text-ink'
                    : 'text-ink-muted hover:text-ink'
                )}
              >
                {tab.label}
                {tab.id !== 'all' && tab.count > 0 ? ` (${tab.count})` : ''}
              </button>
            );
          })}
        </div>

        {/* Google Service + Date Range + Search Filters */}
        <div className="flex flex-col md:flex-row md:items-center gap-2">
          <div className="relative flex-1 min-w-[180px]">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-ink-muted"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search workflow or action step..."
              aria-label="Search executions by workflow name or step"
              className="w-full h-9 rounded-lg border border-border bg-surface pl-8 pr-3 text-[12px] text-ink placeholder:text-ink-muted focus:outline-none focus:border-border-strong"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary">
              <Filter className="h-3.5 w-3.5 text-ink-muted shrink-0" aria-hidden="true" />
              <span className="sr-only">Google service</span>
              <select
                aria-label="Filter by Google service"
                value={serviceFilter}
                onChange={(e) =>
                  setServiceFilter(e.target.value as ActivityServiceFilter)
                }
                className="h-9 rounded-lg border border-border bg-surface px-2.5 text-[12px] font-medium text-ink focus:outline-none focus:border-border-strong cursor-pointer"
              >
                <option value="all">All Google services</option>
                {GOOGLE_INTEGRATIONS.map((svc) => (
                  <option key={svc.id} value={svc.id}>
                    {svc.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary">
              <Calendar className="h-3.5 w-3.5 text-ink-muted shrink-0" aria-hidden="true" />
              <span className="sr-only">Date range</span>
              <select
                aria-label="Filter by date range"
                value={datePreset}
                onChange={(e) =>
                  setDatePreset(e.target.value as ActivityDateRangePreset)
                }
                className="h-9 rounded-lg border border-border bg-surface px-2.5 text-[12px] font-medium text-ink focus:outline-none focus:border-border-strong cursor-pointer"
              >
                <option value="all">Any date</option>
                <option value="today">Today</option>
                <option value="last_7_days">Last 7 days</option>
                <option value="last_30_days">Last 30 days</option>
                <option value="custom">Custom dates</option>
              </select>
            </label>

            {datePreset === 'custom' && (
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="date"
                  aria-label="From date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="h-9 rounded-lg border border-border bg-surface px-2 text-[12px] text-ink tabular-nums focus:outline-none focus:border-border-strong"
                />
                <span className="text-[11px] text-ink-muted">to</span>
                <input
                  type="date"
                  aria-label="To date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                  className="h-9 rounded-lg border border-border bg-surface px-2 text-[12px] text-ink tabular-nums focus:outline-none focus:border-border-strong"
                />
              </div>
            )}

            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                leftIcon={<X className="h-3.5 w-3.5" />}
                onClick={clearAllFilters}
              >
                Clear filters
              </Button>
            )}
          </div>
        </div>
      </div>

      {visibleExecutions.length === 0 && (
        <div className="px-4 sm:px-5 py-7 text-[13px] text-ink-secondary space-y-2">
          <p>
            No workflow runs match the current filters
            {skippedCount > 0 && !showSkippedChecks
              ? ` (${skippedCount} silent background ${
                  skippedCount === 1 ? 'check' : 'checks'
                } hidden)`
              : ''}
            .
          </p>
          {hasActiveFilters && (
            <Button variant="outline" size="sm" onClick={clearAllFilters}>
              Reset all filters
            </Button>
          )}
        </div>
      )}

      <AnimatePresence initial={false}>
        {visibleExecutions.map((exec, idx) => {
          const effectiveStatus = resolveEffectiveExecutionStatus(exec);
          const meta = getExecutionStatusMeta(effectiveStatus);
          const StatusIcon = meta.Icon;
          const isRunning =
            effectiveStatus === 'running' || effectiveStatus === 'queued';
          const canSelect = Boolean(onToggleSelect) && !isRunning;
          const isChecked = canSelect && Boolean(selectedIds[exec.id]);

          const executedAtMs =
            exec.completedAtMs ?? exec.updatedAtMs ?? exec.queuedAtMs;
          const executedAtLabel = formatExecutionDateTime(executedAtMs, {
            timeZone: nowMs > 0 ? undefined : 'UTC',
          });
          const relativeLabel = formatRelative(executedAtMs, nowMs);

          const timeline = buildReadableExecutionTimeline(
            { ...exec, status: effectiveStatus },
            { pendingApprovalTasks: approvalTasks }
          );
          const counts = summarizeExecutionActionCounts(
            { ...exec, status: effectiveStatus },
            timeline,
            approvalTasks
          );
          const durationLabel = formatExecutionDuration(
            exec.startedAtMs ?? exec.queuedAtMs,
            exec.completedAtMs,
            counts.durationMs ?? undefined
          );
          const cleanSummary = formatCleanActivitySummary({
            ...exec,
            status: effectiveStatus,
          });
          const previewSteps = timeline.slice(0, 5);
          const remainingStepCount = Math.max(0, timeline.length - 5);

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

              <div className="min-w-0 flex-1 space-y-2.5">
                {/* Header row: Workflow Name, Final Status, Time, Duration, and Controls */}
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <button
                        type="button"
                        onClick={() => onViewDetails(exec)}
                        className="text-left text-[15px] font-semibold text-ink hover:text-accent transition-colors truncate cursor-pointer"
                      >
                        {exec.workflowName}
                      </button>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 text-[12px] font-semibold shrink-0 whitespace-nowrap',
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

                    {/* Connected Google Services + Time + Duration */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-muted">
                      {exec.services && exec.services.length > 0 && (
                        <div className="inline-flex flex-wrap items-center gap-2">
                          {exec.services.map((svcId) => {
                            const conn = connections[svcId];
                            const isConnected = conn?.status === 'connected';
                            const label =
                              GOOGLE_INTEGRATION_BY_ID[svcId]?.name ?? svcId;
                            return (
                              <span
                                key={svcId}
                                className="inline-flex items-center gap-1 text-[12px] font-medium text-ink-secondary whitespace-nowrap"
                                title={
                                  conn
                                    ? `${label}: ${conn.status}${conn.accountEmail ? ` (${conn.accountEmail})` : ''}`
                                    : label
                                }
                              >
                                <GoogleServiceIcon
                                  serviceId={svcId}
                                  className="h-3.5 w-3.5 shrink-0"
                                />
                                <span>{label}</span>
                                {conn && !isConnected && (
                                  <span className="text-[11px] text-danger">
                                    (Disconnected)
                                  </span>
                                )}
                              </span>
                            );
                          })}
                        </div>
                      )}
                      <span className="font-mono tabular-nums text-[12px] text-ink-muted">
                        {executedAtLabel} ({relativeLabel})
                      </span>
                      {durationLabel && (
                        <span className="inline-flex items-center gap-1 font-mono tabular-nums text-[12px] text-ink-muted whitespace-nowrap">
                          <Timer className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{durationLabel}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 sm:justify-end shrink-0">
                    {onToggleWorkflowStatus &&
                      workflowStatuses[exec.workflowId] &&
                      workflowStatuses[exec.workflowId] !== 'draft' &&
                      (effectiveStatus === 'failed' ||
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
                    {onRetryExecution && effectiveStatus === 'failed' && (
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
                      Inspect steps
                    </Button>
                  </div>
                </div>

                {/* Human-readable summary */}
                <p className="text-[13px] font-medium text-ink-secondary leading-snug">
                  {cleanSummary}
                </p>

                {/* Inline Readable Execution Timeline */}
                {previewSteps.length > 0 && (
                  <ol
                    aria-label={`Timeline for ${exec.workflowName}`}
                    className="rounded-lg border border-border bg-paper-muted/25 px-3 py-2.5 space-y-1.5"
                  >
                    {previewSteps.map((step) => {
                      const stepMeta = getTimelineDotMeta(step.status);
                      const StepIcon = stepMeta.Icon;
                      return (
                        <li
                          key={step.id}
                          className="flex items-start gap-2 text-[13px] leading-snug"
                        >
                          <StepIcon
                            className={cn(
                              'h-3.5 w-3.5 mt-0.5 shrink-0',
                              stepMeta.toneClass,
                              step.status === 'running' && 'animate-spin'
                            )}
                            aria-hidden="true"
                          />
                          <span
                            className={cn(
                              'min-w-0',
                              step.status === 'failed'
                                ? 'text-danger font-medium'
                                : step.status === 'awaiting_approval'
                                  ? 'text-accent font-medium'
                                  : step.status === 'skipped'
                                    ? 'text-ink-muted'
                                    : 'text-ink'
                            )}
                          >
                            {step.title}
                          </span>
                        </li>
                      );
                    })}
                    {remainingStepCount > 0 && (
                      <li>
                        <button
                          type="button"
                          onClick={() => onViewDetails(exec)}
                          className="inline-flex items-center gap-1 text-[12px] font-semibold text-accent hover:underline cursor-pointer pt-0.5"
                        >
                          <span>
                            View all {timeline.length} steps in full timeline
                          </span>
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </li>
                    )}
                  </ol>
                )}

                {/* Failure diagnostic notice if any */}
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
                        ? ` · ${
                            formatRetryCountdownLabel(exec.nextRetryAtMs) ??
                            'Retry queued'
                          }`
                        : ''}
                      {(exec.workflowPausedOnFailure ||
                        workflowStatuses[exec.workflowId] === 'paused') &&
                      effectiveStatus === 'failed'
                        ? ' · Workflow paused'
                        : ''}
                    </p>
                    {effectiveStatus === 'failed' && (
                      <p className="text-[12px] text-ink-secondary leading-snug">
                        {exec.failureClassification.explanation}
                      </p>
                    )}
                  </div>
                )}

                {/* Compact Action Outcomes Strip */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] tabular-nums text-ink-muted">
                  <span className="text-sage font-medium whitespace-nowrap">
                    {counts.completedCount} completed{' '}
                    {counts.completedCount === 1 ? 'action' : 'actions'}
                  </span>
                  {counts.failedCount > 0 && (
                    <span className="text-danger font-semibold whitespace-nowrap">
                      {counts.failedCount} failed{' '}
                      {counts.failedCount === 1 ? 'action' : 'actions'}
                    </span>
                  )}
                  {counts.pendingApprovalCount > 0 && (
                    <span className="text-accent font-semibold whitespace-nowrap">
                      {counts.pendingApprovalCount} pending{' '}
                      {counts.pendingApprovalCount === 1
                        ? 'approval'
                        : 'approvals'}
                    </span>
                  )}
                  {counts.skippedCount > 0 && (
                    <span className="text-ink-muted whitespace-nowrap">
                      {counts.skippedCount} skipped
                    </span>
                  )}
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
