'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  Edit3,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { EmptyState, ListRowSkeleton } from '@/components/ui/EmptyState';
import { ScheduleConfigurator } from '@/components/automations/ScheduleConfigurator';
import { GOOGLE_INTEGRATION_BY_ID } from '@/lib/integrations/google/catalog';
import {
  formatScheduledDateTime,
  validateScheduleConfig,
} from '@/lib/engine/schedule-calculator';
import type {
  ExecutionScheduleConfig,
  ScheduleLifecycleStatus,
  SchedulerInfrastructureStatus,
  WorkflowScheduleRecord,
} from '@/lib/engine/schedule-types';

function getScheduleStatusMeta(status: ScheduleLifecycleStatus): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'active':
      return { label: 'Active', toneClass: 'text-sage' };
    case 'paused':
      return { label: 'Paused', toneClass: 'text-ink-muted' };
    case 'completed':
      return { label: 'Completed', toneClass: 'text-sage' };
    case 'cancelled':
      return { label: 'Cancelled', toneClass: 'text-danger' };
  }
}

function getLastOutcomeColor(
  status?: WorkflowScheduleRecord['lastExecutionStatus']
): string {
  switch (status) {
    case 'succeeded':
      return 'text-sage';
    case 'awaiting_approval':
      return 'text-accent';
    case 'failed':
      return 'text-danger';
    default:
      return 'text-ink-muted';
  }
}

interface SchedulesPanelProps {
  schedules: WorkflowScheduleRecord[];
  schedulerStatus: SchedulerInfrastructureStatus | null;
  loading: boolean;
  onRefresh: () => void;
  onMutateSchedule: (
    scheduleId: string,
    action: 'pause' | 'resume' | 'cancel' | 'edit',
    config?: ExecutionScheduleConfig
  ) => Promise<{ ok: boolean; error?: string }>;
  onOpenCreate: () => void;
}

export function SchedulesPanel({
  schedules,
  schedulerStatus,
  loading,
  onRefresh,
  onMutateSchedule,
  onOpenCreate,
}: SchedulesPanelProps) {
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [draftConfig, setDraftConfig] =
    React.useState<ExecutionScheduleConfig | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [confirmCancelId, setConfirmCancelId] = React.useState<string | null>(
    null
  );
  const [feedback, setFeedback] = React.useState<{
    tone: 'error' | 'info' | 'success';
    message: string;
  } | null>(null);

  const startEditing = (sched: WorkflowScheduleRecord) => {
    setFeedback(null);
    setConfirmCancelId(null);
    setEditingId(sched.id);
    setDraftConfig({ ...sched.config });
  };

  const handleAction = async (
    scheduleId: string,
    action: 'pause' | 'resume' | 'cancel' | 'edit',
    config?: ExecutionScheduleConfig
  ) => {
    setFeedback(null);
    if (action === 'edit' && config) {
      const check = validateScheduleConfig(config, { allowPastOnceMs: false });
      if (!check.ok) {
        setFeedback({ tone: 'error', message: check.error });
        return;
      }
      config = check.config;
    }

    setBusyId(scheduleId);
    const res = await onMutateSchedule(scheduleId, action, config);
    setBusyId(null);

    if (!res.ok) {
      setFeedback({
        tone: 'error',
        message: res.error || 'Could not update schedule.',
      });
      return;
    }

    if (action === 'edit') {
      setEditingId(null);
      setDraftConfig(null);
      setFeedback({ tone: 'success', message: 'Schedule updated.' });
    } else if (action === 'cancel') {
      setConfirmCancelId(null);
      setFeedback({ tone: 'info', message: 'Schedule cancelled.' });
    }
  };

  return (
    <div className="space-y-5">
      {/* Honest Backend Scheduler Availability Card */}
      {schedulerStatus && !schedulerStatus.enabled ? (
        <Surface tone="accent" padding="md" className="space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                className="h-4 w-4 text-accent shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-[14px] font-semibold text-ink">
                  {schedulerStatus.headline}
                </p>
                <p className="text-[13px] text-ink-secondary leading-relaxed">
                  {schedulerStatus.detail}
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              leftIcon={
                <RefreshCw
                  className={cn('h-3.5 w-3.5', loading && 'animate-spin')}
                />
              }
              disabled={loading}
              onClick={onRefresh}
              className="shrink-0"
            >
              Recheck scheduler
            </Button>
          </div>
          {schedulerStatus.missingRequirements.length > 0 && (
            <ul className="list-disc pl-6 space-y-1 text-[12px] text-ink-secondary">
              {schedulerStatus.missingRequirements.map((req, idx) => (
                <li key={idx}>{req}</li>
              ))}
            </ul>
          )}
          {schedulerStatus.remediation && (
            <p className="text-[12px] font-medium text-ink pl-6 leading-relaxed">
              Next step: {schedulerStatus.remediation}
            </p>
          )}
        </Surface>
      ) : schedulerStatus ? (
        <Surface tone="paper" padding="md" className="space-y-1.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
              <p className="text-[14px] font-semibold text-ink">
                {schedulerStatus.headline}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              leftIcon={
                <RefreshCw
                  className={cn('h-3.5 w-3.5', loading && 'animate-spin')}
                />
              }
              disabled={loading}
              onClick={onRefresh}
            >
              Refresh
            </Button>
          </div>
          <p className="text-[12px] text-ink-secondary leading-relaxed">
            {schedulerStatus.detail}
          </p>
        </Surface>
      ) : null}

      {feedback && (
        <div
          role="status"
          className={cn(
            'rounded-lg border px-3.5 py-2.5 text-[13px] font-medium',
            feedback.tone === 'error'
              ? 'border-danger/40 bg-danger/5 text-danger'
              : feedback.tone === 'success'
                ? 'border-sage/40 bg-sage/5 text-sage'
                : 'border-border bg-paper-muted/50 text-ink-secondary'
          )}
        >
          {feedback.message}
        </div>
      )}

      {loading && schedules.length === 0 ? (
        <ListRowSkeleton rows={3} />
      ) : schedules.length === 0 ? (
        <EmptyState
          icon={<CalendarClock className="h-5 w-5" />}
          title="No persistent schedules yet"
          description="Create an automation and choose once, hourly, daily, weekly, monthly, custom, or event-based scheduling on the Review screen."
          action={
            <Button
              variant="primary"
              size="md"
              leftIcon={<Plus className="h-4 w-4" />}
              onClick={onOpenCreate}
            >
              Create scheduled automation
            </Button>
          }
        />
      ) : (
        <Surface
          tone="paper"
          padding="none"
          className="divide-y divide-border overflow-hidden"
        >
          {schedules.map((sched) => {
            const statusMeta = getScheduleStatusMeta(sched.status);
            const busy = busyId === sched.id;
            const isEditing = editingId === sched.id && draftConfig !== null;
            const isConfirmingCancel = confirmCancelId === sched.id;
            const serviceNames = sched.services
              .map((s) => GOOGLE_INTEGRATION_BY_ID[s]?.name ?? s)
              .join(', ');

            const nextRunText =
              sched.status === 'active'
                ? sched.config.mode === 'event_driven'
                  ? 'On matching Workspace event'
                  : formatScheduledDateTime(
                      sched.nextRunAtMs,
                      sched.config.timezone
                    )
                : sched.status === 'completed'
                  ? 'Completed one-time schedule'
                  : sched.status === 'cancelled'
                    ? 'Cancelled'
                    : 'Paused';

            return (
              <div key={sched.id} className="p-4 sm:p-5 space-y-3">
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h3 className="text-[16px] font-semibold text-ink truncate">
                        {sched.workflowName}
                      </h3>
                      <span
                        className={cn(
                          'text-[12px] font-semibold shrink-0',
                          statusMeta.toneClass
                        )}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    <p className="text-[13px] text-ink-secondary">
                      {sched.frequencySummary}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-muted">
                      <span>{serviceNames || 'Workspace'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-ink">
                        Next run: {nextRunText}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        Time zone: {sched.config.timezone}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        Runs recorded: {sched.runCount}
                      </span>
                    </div>

                    {sched.lastRunAtMs && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] pt-0.5">
                        <span className="font-mono tabular-nums text-ink-muted">
                          Last run:{' '}
                          {formatScheduledDateTime(
                            sched.lastRunAtMs,
                            sched.config.timezone
                          )}
                        </span>
                        {sched.lastExecutionStatus && (
                          <>
                            <span aria-hidden="true" className="text-ink-muted">
                              ·
                            </span>
                            <span
                              className={cn(
                                'font-semibold capitalize',
                                getLastOutcomeColor(sched.lastExecutionStatus)
                              )}
                            >
                              {sched.lastExecutionStatus.replace('_', ' ')}
                            </span>
                          </>
                        )}
                        {sched.lastExecutionSummary && (
                          <span className="text-ink-secondary truncate max-w-xl">
                            — {sched.lastExecutionSummary}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Link
                      href={`/workflows/${sched.workflowId}/review`}
                      className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
                    >
                      Open workflow
                    </Link>

                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      leftIcon={<Edit3 className="h-3.5 w-3.5" />}
                      onClick={() =>
                        isEditing ? setEditingId(null) : startEditing(sched)
                      }
                    >
                      {isEditing ? 'Close editor' : 'Edit'}
                    </Button>

                    {sched.status === 'active' ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        loading={busy}
                        leftIcon={<Pause className="h-3.5 w-3.5" />}
                        onClick={() => handleAction(sched.id, 'pause')}
                      >
                        Pause
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        loading={busy}
                        leftIcon={<Play className="h-3.5 w-3.5" />}
                        onClick={() => handleAction(sched.id, 'resume')}
                      >
                        {sched.status === 'completed' ||
                        sched.status === 'cancelled'
                          ? 'Reactivate'
                          : 'Resume'}
                      </Button>
                    )}

                    {sched.status !== 'cancelled' && !isConfirmingCancel && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                        onClick={() => setConfirmCancelId(sched.id)}
                        className="text-ink-muted hover:text-danger"
                      >
                        Cancel
                      </Button>
                    )}
                  </div>
                </div>

                {isConfirmingCancel && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/35 bg-danger/5 px-3.5 py-2.5 text-[12px]">
                    <span className="font-medium text-ink">
                      Cancel this persistent schedule? Future automatic runs will stop until you reactivate or edit it.
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => setConfirmCancelId(null)}
                      >
                        Keep schedule
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        loading={busy}
                        onClick={() => handleAction(sched.id, 'cancel')}
                      >
                        Confirm cancel
                      </Button>
                    </div>
                  </div>
                )}

                {isEditing && draftConfig && (
                  <div className="rounded-xl border border-border-strong bg-surface p-4 space-y-4">
                    <ScheduleConfigurator
                      value={draftConfig}
                      onChange={setDraftConfig}
                      schedulerStatus={schedulerStatus}
                      compact
                    />
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        leftIcon={<X className="h-3.5 w-3.5" />}
                        onClick={() => {
                          setEditingId(null);
                          setDraftConfig(null);
                        }}
                      >
                        Discard
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        loading={busy}
                        leftIcon={<Check className="h-3.5 w-3.5" />}
                        onClick={() =>
                          handleAction(sched.id, 'edit', draftConfig)
                        }
                      >
                        Save schedule
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </Surface>
      )}
    </div>
  );
}
