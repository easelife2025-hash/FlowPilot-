'use client';

import * as React from 'react';
import {
  Calculator,
  Calendar,
  Clock,
  Info,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import {
  AUTOMATION_TYPE_ORDER,
  DEFAULT_TIME_ESTIMATES,
  formatMinutesDuration,
  mergeTimeEstimateConfigs,
  type AutomationTimeEstimateMap,
  type AutomationTypeId,
  type DashboardAnalyticsFilters,
  type DashboardAnalyticsSummary,
  type PersistedTimeEstimateOverrides,
  type TimeEstimateBasis,
} from '@/lib/engine/dashboard-analytics';
import { formatExecutionDuration } from '@/lib/engine/activity-summary';
import type { ActivityDateRangePreset } from '@/lib/engine/execution-timeline';
import {
  GOOGLE_INTEGRATIONS,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import { cn } from '@/lib/utils';

const DATE_PRESET_OPTIONS: { value: ActivityDateRangePreset; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: 'today', label: 'Today' },
  { value: 'last_7_days', label: 'Last 7 days' },
  { value: 'last_30_days', label: 'Last 30 days' },
  { value: 'custom', label: 'Custom range' },
];

export interface AutomationAnalyticsSectionProps {
  analytics: DashboardAnalyticsSummary;
  filters: DashboardAnalyticsFilters;
  onChangeFilters: (next: DashboardAnalyticsFilters) => void;
  timeEstimates: AutomationTimeEstimateMap;
  savingEstimates: boolean;
  estimatesNotice: string | null;
  onSaveTimeEstimates: (
    overrides: PersistedTimeEstimateOverrides,
    opts?: { reset?: boolean }
  ) => Promise<void>;
  onJumpToFailedExecutions: () => void;
  onJumpToApprovals: () => void;
  loading?: boolean;
}

export function AutomationAnalyticsSection({
  analytics,
  filters,
  onChangeFilters,
  timeEstimates,
  savingEstimates,
  estimatesNotice,
  onSaveTimeEstimates,
  onJumpToFailedExecutions,
  onJumpToApprovals,
  loading = false,
}: AutomationAnalyticsSectionProps) {
  const [configOpen, setConfigOpen] = React.useState(false);
  const [draftOverrides, setDraftOverrides] =
    React.useState<PersistedTimeEstimateOverrides>({});

  const openEstimateEditor = () => {
    const initial: PersistedTimeEstimateOverrides = {};
    for (const typeId of AUTOMATION_TYPE_ORDER) {
      initial[typeId] = {
        minutesPerUnit: timeEstimates[typeId].minutesPerUnit,
        timingBasis: timeEstimates[typeId].timingBasis,
      };
    }
    setDraftOverrides(initial);
    setConfigOpen(true);
  };

  const draftEstimatesMap = React.useMemo(
    () => mergeTimeEstimateConfigs(draftOverrides),
    [draftOverrides]
  );

  const handleDraftMinutesChange = (typeId: AutomationTypeId, rawValue: string) => {
    const parsed = rawValue.trim() === '' ? 0 : Number(rawValue);
    const safeMinutes = Number.isFinite(parsed)
      ? Math.max(0, Math.min(180, Math.round(parsed * 10) / 10))
      : 0;
    setDraftOverrides((prev) => ({
      ...prev,
      [typeId]: {
        minutesPerUnit: safeMinutes,
        timingBasis:
          prev[typeId]?.timingBasis ?? timeEstimates[typeId].timingBasis,
      },
    }));
  };

  const handleDraftBasisChange = (
    typeId: AutomationTypeId,
    basis: TimeEstimateBasis
  ) => {
    setDraftOverrides((prev) => ({
      ...prev,
      [typeId]: {
        minutesPerUnit:
          prev[typeId]?.minutesPerUnit ?? timeEstimates[typeId].minutesPerUnit,
        timingBasis: basis,
      },
    }));
  };

  const handleResetDefaults = async () => {
    const defaults: PersistedTimeEstimateOverrides = {};
    for (const typeId of AUTOMATION_TYPE_ORDER) {
      defaults[typeId] = {
        minutesPerUnit: DEFAULT_TIME_ESTIMATES[typeId].defaultMinutesPerUnit,
        timingBasis: 'estimated',
      };
    }
    setDraftOverrides(defaults);
    await onSaveTimeEstimates({}, { reset: true });
  };

  const handleSubmitEstimates = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSaveTimeEstimates(draftOverrides);
  };

  const activeServiceName =
    filters.service === 'all'
      ? null
      : GOOGLE_INTEGRATIONS.find((s) => s.id === filters.service)?.name ??
        filters.service;

  const measuredRuntimeFormatted =
    analytics.measuredRuntimeCount > 0
      ? formatExecutionDuration(undefined, undefined, analytics.measuredRuntimeMs)
      : null;

  return (
    <section aria-labelledby="analytics-heading" className="space-y-3">
      {/* Header & Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <h3
              id="analytics-heading"
              className="text-[14px] font-semibold text-ink"
            >
              Automation analytics
            </h3>
            {loading && (
              <span className="text-[12px] text-ink-muted">Syncing...</span>
            )}
          </div>
          <p className="text-[12px] text-ink-muted">
            {activeServiceName
              ? `Filtered by ${activeServiceName}`
              : 'Across all connected Google services'}
            {filters.datePreset !== 'all'
              ? ` · ${
                  DATE_PRESET_OPTIONS.find((d) => d.value === filters.datePreset)
                    ?.label ?? 'Selected dates'
                }`
              : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={configOpen ? 'primary' : 'outline'}
            size="sm"
            leftIcon={<SlidersHorizontal className="h-3.5 w-3.5" />}
            onClick={() => {
              if (configOpen) {
                setConfigOpen(false);
              } else {
                openEstimateEditor();
              }
            }}
          >
            Time estimates
          </Button>
        </div>
      </div>

      {/* Date & Google Integration Filter Strip */}
      <Surface tone="paper" padding="sm" className="space-y-2.5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5">
          {/* Date preset selector */}
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter analytics by date range"
          >
            <span className="inline-flex items-center gap-1 text-[12px] font-medium text-ink-muted mr-1">
              <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Date:</span>
            </span>
            {DATE_PRESET_OPTIONS.map((opt) => {
              const selected = filters.datePreset === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() =>
                    onChangeFilters({
                      ...filters,
                      datePreset: opt.value,
                    })
                  }
                  className={cn(
                    'min-h-[36px] sm:min-h-[32px] px-2.5 rounded-lg text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation',
                    selected
                      ? 'bg-accent text-white'
                      : 'bg-surface text-ink-secondary border border-border hover:text-ink hover:border-border-strong'
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* Google service selector */}
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter analytics by Google integration"
          >
            <span className="text-[12px] font-medium text-ink-muted mr-1">
              Service:
            </span>
            <button
              type="button"
              onClick={() =>
                onChangeFilters({
                  ...filters,
                  service: 'all',
                })
              }
              className={cn(
                'min-h-[36px] sm:min-h-[32px] px-2.5 rounded-lg text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation',
                filters.service === 'all'
                  ? 'bg-accent text-white'
                  : 'bg-surface text-ink-secondary border border-border hover:text-ink hover:border-border-strong'
              )}
            >
              All services
            </button>
            {GOOGLE_INTEGRATIONS.map((svc) => {
              const selected = filters.service === svc.id;
              return (
                <button
                  key={svc.id}
                  type="button"
                  onClick={() =>
                    onChangeFilters({
                      ...filters,
                      service: svc.id as GoogleServiceId,
                    })
                  }
                  className={cn(
                    'inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-[32px] px-2.5 rounded-lg text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation',
                    selected
                      ? 'bg-accent text-white'
                      : 'bg-surface text-ink-secondary border border-border hover:text-ink hover:border-border-strong'
                  )}
                >
                  <GoogleServiceIcon
                    serviceId={svc.id as GoogleServiceId}
                    size="sm"
                    bare
                    className="h-3.5 w-3.5"
                  />
                  <span>{svc.name.replace('Google ', '')}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Custom date inputs */}
        {filters.datePreset === 'custom' && (
          <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-border">
            <label className="flex items-center gap-2 text-[12px] font-medium text-ink-secondary">
              <span>From</span>
              <input
                type="date"
                value={filters.fromDate || ''}
                onChange={(e) =>
                  onChangeFilters({
                    ...filters,
                    fromDate: e.target.value,
                  })
                }
                className="min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[13px] font-mono text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </label>
            <label className="flex items-center gap-2 text-[12px] font-medium text-ink-secondary">
              <span>To</span>
              <input
                type="date"
                value={filters.toDate || ''}
                onChange={(e) =>
                  onChangeFilters({
                    ...filters,
                    toDate: e.target.value,
                  })
                }
                className="min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[13px] font-mono text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </label>
          </div>
        )}
      </Surface>

      {/* 7 Metrics Grid */}
      <div className="rounded-xl border border-border bg-surface overflow-hidden divide-y divide-border">
        {/* Top Row: 4 Core Counts */}
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-border">
          <div className="p-4 sm:p-5 border-r border-border lg:border-r-0">
            <p className="text-[12px] font-medium text-ink-muted">
              Active workflows
            </p>
            <p className="mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em] text-ink">
              {analytics.activeWorkflows}
            </p>
            <p className="mt-1 text-[11px] text-ink-muted font-mono tabular-nums">
              {analytics.totalWorkflows} total configured
            </p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-[12px] font-medium text-ink-muted">
              Total executions
            </p>
            <p className="mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em] text-ink">
              {analytics.totalExecutions}
            </p>
            <p className="mt-1 text-[11px] text-ink-muted font-mono tabular-nums">
              {analytics.runningExecutions > 0
                ? `${analytics.runningExecutions} in progress`
                : analytics.skippedChecksCount > 0
                  ? `${analytics.skippedChecksCount} idle checks excluded`
                  : 'Recorded workflow runs'}
            </p>
          </div>

          <div className="p-4 sm:p-5 border-r border-border lg:border-r-0">
            <p className="text-[12px] font-medium text-ink-muted">
              Successful executions
            </p>
            <p className="mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em] text-sage">
              {analytics.successfulExecutions}
            </p>
            <p className="mt-1 text-[11px] text-ink-muted font-mono tabular-nums">
              {analytics.observedSuccessRatePct !== null
                ? `${analytics.observedSuccessRatePct}% observed completion`
                : 'No completed runs yet'}
            </p>
          </div>

          <button
            type="button"
            onClick={onJumpToFailedExecutions}
            className="p-4 sm:p-5 text-left hover:bg-surface-subtle/40 transition-colors cursor-pointer touch-manipulation"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12px] font-medium text-ink-muted">
                Failed executions
              </p>
              {analytics.failedExecutions > 0 && (
                <span className="text-[11px] font-semibold text-danger">
                  Inspect →
                </span>
              )}
            </div>
            <p
              className={cn(
                'mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em]',
                analytics.failedExecutions > 0 ? 'text-danger' : 'text-ink'
              )}
            >
              {analytics.failedExecutions}
            </p>
            <p className="mt-1 text-[11px] text-ink-muted">
              {analytics.failedExecutions > 0
                ? 'Requires attention or retry'
                : 'No execution failures'}
            </p>
          </button>
        </div>

        {/* Bottom Row: Pending approvals, Tasks completed, Estimated time saved */}
        <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-border">
          <button
            type="button"
            onClick={onJumpToApprovals}
            className="p-4 sm:p-5 text-left hover:bg-surface-subtle/40 transition-colors cursor-pointer touch-manipulation"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12px] font-medium text-ink-muted">
                Pending approvals
              </p>
              {analytics.pendingApprovals > 0 && (
                <span className="text-[11px] font-semibold text-accent">
                  Review →
                </span>
              )}
            </div>
            <p
              className={cn(
                'mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em]',
                analytics.pendingApprovals > 0 ? 'text-accent' : 'text-ink'
              )}
            >
              {analytics.pendingApprovals}
            </p>
            <p className="mt-1 text-[11px] text-ink-muted">
              {analytics.pendingApprovals > 0
                ? 'Waiting for your confirmation'
                : 'No actions waiting'}
            </p>
          </button>

          <div className="p-4 sm:p-5">
            <p className="text-[12px] font-medium text-ink-muted">
              Tasks completed
            </p>
            <p className="mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em] text-ink">
              {analytics.tasksCompleted}
            </p>
            <p className="mt-1 text-[11px] text-ink-muted">
              {measuredRuntimeFormatted
                ? `Measured runtime: ${measuredRuntimeFormatted} (${analytics.measuredRuntimeCount} runs)`
                : 'Recorded items processed cleanly'}
            </p>
          </div>

          <div className="p-4 sm:p-5 bg-surface-subtle/25">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12px] font-medium text-ink-muted">
                Estimated time saved
              </p>
              <button
                type="button"
                onClick={() => {
                  if (configOpen) {
                    setConfigOpen(false);
                  } else {
                    openEstimateEditor();
                  }
                }}
                className="text-[11px] font-semibold text-accent hover:underline cursor-pointer"
              >
                {configOpen ? 'Hide formula' : 'Formula & edit'}
              </button>
            </div>
            <p className="mt-1.5 font-mono text-[24px] font-bold tabular-nums tracking-[-0.02em] text-ink">
              {formatMinutesDuration(analytics.estimatedMinutesSaved)}
            </p>
            <p className="mt-1 flex items-center gap-1 text-[11px] text-ink-muted">
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{analytics.timeSavedBasisLabel}</span>
            </p>
          </div>
        </div>
      </div>

      {/* Transparent Calculation Breakdown & Configurable Time Estimate Editor */}
      {configOpen && (
        <Surface tone="paper" padding="md" className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 border-b border-border pb-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Calculator className="h-4 w-4 text-accent" aria-hidden="true" />
                <h4 className="text-[14px] font-semibold text-ink">
                  Time-saved assumptions &amp; calculation breakdown
                </h4>
              </div>
              <p className="text-[12px] text-ink-secondary leading-relaxed">
                Time saved is calculated only from completed successful runs and
                actual recorded task counts. Failed and skipped runs contribute
                0m. Default values are transparent estimates (not measured)
                unless you enter your team&apos;s measured benchmarks below.
              </p>
            </div>
          </div>

          {estimatesNotice && (
            <p className="text-[12px] font-medium text-sage flex items-center gap-1.5">
              <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{estimatesNotice}</span>
            </p>
          )}

          <form onSubmit={handleSubmitEstimates} className="space-y-3">
            <div className="divide-y divide-border rounded-lg border border-border bg-surface overflow-hidden">
              {analytics.breakdown.map((row) => {
                const draftEntry = draftEstimatesMap[row.typeId];
                const previewSaved =
                  Math.round(
                    row.unitsCounted * draftEntry.minutesPerUnit * 10
                  ) / 10;

                return (
                  <div
                    key={row.typeId}
                    className="p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-[13px] font-semibold text-ink">
                        {row.label}
                      </p>
                      <p className="text-[12px] text-ink-muted">
                        {timeEstimates[row.typeId].description}
                      </p>
                      <p className="text-[12px] font-mono tabular-nums text-ink-secondary pt-0.5">
                        {row.successfulRuns} successful run
                        {row.successfulRuns === 1 ? '' : 's'} ·{' '}
                        {row.unitsCounted} {row.unitLabel}
                        {row.unitsCounted === 1 ? '' : 's'} ×{' '}
                        {draftEntry.minutesPerUnit}m ={' '}
                        <span className="font-semibold text-ink">
                          {formatMinutesDuration(previewSaved)}
                        </span>
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                      <label className="flex items-center gap-1.5 text-[12px] font-medium text-ink-secondary">
                        <span>Min / {row.unitLabel}</span>
                        <input
                          type="number"
                          min={0}
                          max={180}
                          step={0.5}
                          value={draftEntry.minutesPerUnit}
                          onChange={(e) =>
                            handleDraftMinutesChange(row.typeId, e.target.value)
                          }
                          aria-label={`Minutes saved per ${row.unitLabel} for ${row.label}`}
                          className="w-20 min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[13px] font-mono tabular-nums text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        />
                      </label>

                      <select
                        value={draftEntry.timingBasis}
                        onChange={(e) =>
                          handleDraftBasisChange(
                            row.typeId,
                            e.target.value === 'measured_baseline'
                              ? 'measured_baseline'
                              : 'estimated'
                          )
                        }
                        aria-label={`Timing basis for ${row.label}`}
                        className="min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[12px] font-medium text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <option value="estimated">Estimated assumption</option>
                        <option value="measured_baseline">
                          Measured team benchmark
                        </option>
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingEstimates}
                leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                onClick={() => void handleResetDefaults()}
              >
                Reset defaults
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setConfigOpen(false)}
                >
                  Close
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={savingEstimates}
                >
                  Save estimates
                </Button>
              </div>
            </div>
          </form>
        </Surface>
      )}
    </section>
  );
}
