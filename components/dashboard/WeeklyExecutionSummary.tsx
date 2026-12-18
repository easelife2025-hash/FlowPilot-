'use client';

import * as React from 'react';
import { BarChart3 } from 'lucide-react';
import { Surface } from '@/components/ui/Surface';
import type { DashboardAnalyticsSummary } from '@/lib/engine/dashboard-analytics';
import { cn } from '@/lib/utils';

const HEIGHT_CLASS_BUCKETS = [
  'h-0',
  'h-[10%]',
  'h-[20%]',
  'h-[30%]',
  'h-[40%]',
  'h-[50%]',
  'h-[60%]',
  'h-[70%]',
  'h-[80%]',
  'h-[90%]',
  'h-full',
] as const;

function ratioToHeightClass(value: number, max: number): string {
  if (value <= 0 || max <= 0) return 'h-0';
  const ratio = Math.min(1, Math.max(0, value / max));
  const index = Math.max(1, Math.min(10, Math.round(ratio * 10)));
  return HEIGHT_CLASS_BUCKETS[index];
}

export interface WeeklyExecutionSummaryProps {
  weeklySummary: DashboardAnalyticsSummary['weeklySummary'];
  weeklyTotals: DashboardAnalyticsSummary['weeklyTotals'];
}

export function WeeklyExecutionSummary({
  weeklySummary,
  weeklyTotals,
}: WeeklyExecutionSummaryProps) {
  const [selectedDayKey, setSelectedDayKey] = React.useState<string | null>(
    null
  );

  const maxDayTotal = React.useMemo(() => {
    let highest = 0;
    for (const day of weeklySummary) {
      if (day.total > highest) highest = day.total;
    }
    return highest;
  }, [weeklySummary]);

  const activeDay = React.useMemo(() => {
    if (weeklySummary.length === 0) return null;
    if (selectedDayKey) {
      const found = weeklySummary.find((d) => d.dateKey === selectedDayKey);
      if (found) return found;
    }
    const lastWithRuns = [...weeklySummary]
      .reverse()
      .find((d) => d.total > 0);
    return lastWithRuns ?? weeklySummary[weeklySummary.length - 1];
  }, [weeklySummary, selectedDayKey]);

  return (
    <section aria-labelledby="weekly-summary-heading" className="space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-4 w-4 text-ink-muted" aria-hidden="true" />
          <h3
            id="weekly-summary-heading"
            className="text-[14px] font-semibold text-ink"
          >
            Weekly execution summary
          </h3>
        </div>
        <span className="text-[12px] font-mono tabular-nums text-ink-muted">
          {weeklyTotals.windowLabel}
        </span>
      </div>

      <Surface tone="paper" padding="md" className="space-y-4">
        {/* Top Totals Row */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] font-mono tabular-nums text-ink-secondary border-b border-border pb-3">
          <span>
            <strong className="font-semibold text-ink">
              {weeklyTotals.totalExecutions}
            </strong>{' '}
            runs
          </span>
          <span aria-hidden="true">·</span>
          <span className="text-sage">
            <strong className="font-semibold">
              {weeklyTotals.successfulExecutions}
            </strong>{' '}
            successful
          </span>
          <span aria-hidden="true">·</span>
          <span
            className={
              weeklyTotals.failedExecutions > 0 ? 'text-danger' : undefined
            }
          >
            <strong className="font-semibold">
              {weeklyTotals.failedExecutions}
            </strong>{' '}
            failed
          </span>
          {weeklyTotals.awaitingApprovalExecutions > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-accent">
                <strong className="font-semibold">
                  {weeklyTotals.awaitingApprovalExecutions}
                </strong>{' '}
                waiting approval
              </span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span>
            <strong className="font-semibold text-ink">
              {weeklyTotals.tasksCompleted}
            </strong>{' '}
            tasks completed
          </span>
        </div>

        {/* 7-Day Real Activity Bars */}
        {weeklyTotals.totalExecutions === 0 ? (
          <div className="py-5 text-center space-y-1">
            <p className="text-[13px] font-medium text-ink-secondary">
              No executions recorded in this 7-day window
            </p>
            <p className="text-[12px] text-ink-muted">
              Daily counts appear automatically as your workflows run.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div
              className="grid grid-cols-7 gap-1.5 sm:gap-2.5 items-end"
              role="group"
              aria-label="Daily executions over the past 7 days"
            >
              {weeklySummary.map((day) => {
                const isSelected = activeDay?.dateKey === day.dateKey;
                const totalHeightClass = ratioToHeightClass(
                  day.total,
                  maxDayTotal
                );
                const otherInProgress = day.awaitingApproval + day.running;

                return (
                  <button
                    key={day.dateKey}
                    type="button"
                    onClick={() => setSelectedDayKey(day.dateKey)}
                    className={cn(
                      'flex flex-col items-center gap-1.5 rounded-lg p-1.5 transition-colors cursor-pointer touch-manipulation min-h-[44px]',
                      isSelected
                        ? 'bg-surface-subtle ring-1 ring-border-strong'
                        : 'hover:bg-surface-subtle/50'
                    )}
                    aria-pressed={isSelected}
                    aria-label={`${day.fullLabel}: ${day.total} executions`}
                  >
                    <span className="font-mono text-[11px] font-semibold tabular-nums text-ink-secondary">
                      {day.total}
                    </span>

                    <div className="w-full h-24 rounded-md bg-canvas border border-border/70 flex items-end justify-center p-1 overflow-hidden">
                      {day.total > 0 ? (
                        <div
                          className={cn(
                            'w-full max-w-[24px] rounded-sm overflow-hidden flex flex-col justify-end gap-[1px]',
                            totalHeightClass
                          )}
                        >
                          {day.failed > 0 && (
                            <span
                              className={cn(
                                'w-full bg-danger',
                                ratioToHeightClass(day.failed, day.total)
                              )}
                            />
                          )}
                          {otherInProgress > 0 && (
                            <span
                              className={cn(
                                'w-full bg-accent',
                                ratioToHeightClass(otherInProgress, day.total)
                              )}
                            />
                          )}
                          {day.succeeded > 0 && (
                            <span
                              className={cn(
                                'w-full bg-sage',
                                ratioToHeightClass(day.succeeded, day.total)
                              )}
                            />
                          )}
                        </div>
                      ) : (
                        <span className="w-full max-w-[20px] h-[2px] rounded-full bg-border" />
                      )}
                    </div>

                    <span
                      className={cn(
                        'text-[11px] font-medium',
                        isSelected ? 'text-ink font-semibold' : 'text-ink-muted'
                      )}
                    >
                      {day.shortLabel}
                    </span>
                  </button>
                );
              })}
            </div>

            {activeDay && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border text-[12px]">
                <span className="font-semibold text-ink">
                  {activeDay.fullLabel}
                </span>
                <span className="font-mono tabular-nums text-ink-secondary">
                  {activeDay.total === 0
                    ? '0 runs recorded'
                    : `${activeDay.succeeded} succeeded · ${activeDay.failed} failed${
                        activeDay.awaitingApproval > 0
                          ? ` · ${activeDay.awaitingApproval} waiting`
                          : ''
                      } · ${activeDay.tasksCompleted} tasks completed`}
                </span>
              </div>
            )}
          </div>
        )}
      </Surface>
    </section>
  );
}
