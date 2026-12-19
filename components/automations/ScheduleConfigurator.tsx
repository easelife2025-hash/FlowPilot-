'use client';

import * as React from 'react';
import { AlertTriangle, CalendarClock, Globe } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useHydrated } from '@/hooks/useHydrated';
import type { ScheduleMode } from '@/lib/automations/workflow-catalogue';
import {
  COMMON_IANA_TIMEZONES,
  buildExecutionScheduleSpecFromConfig,
  computeNextRunAtMs,
  detectBrowserTimeZone,
  formatScheduledDateTime,
  formatUtcMsToLocalInputValue,
  normalizeScheduleConfig,
  validateScheduleConfig,
} from '@/lib/engine/schedule-calculator';
import type {
  CustomIntervalUnit,
  CustomScheduleKind,
  ExecutionScheduleConfig,
  SchedulerInfrastructureStatus,
} from '@/lib/engine/schedule-types';

const MODE_LABELS: { mode: ScheduleMode; label: string }[] = [
  { mode: 'event_driven', label: 'Event-based trigger (when activity arrives)' },
  { mode: 'once', label: 'Run once' },
  { mode: 'hourly', label: 'Every hour' },
  { mode: 'daily', label: 'Daily' },
  { mode: 'weekdays', label: 'Weekdays (Mon–Fri)' },
  { mode: 'weekly', label: 'Weekly' },
  { mode: 'monthly', label: 'Monthly' },
  { mode: 'custom', label: 'Custom schedule' },
];

const WEEKDAY_BUTTONS: { value: number; short: string; label: string }[] = [
  { value: 0, short: 'Sun', label: 'Sunday' },
  { value: 1, short: 'Mon', label: 'Monday' },
  { value: 2, short: 'Tue', label: 'Tuesday' },
  { value: 3, short: 'Wed', label: 'Wednesday' },
  { value: 4, short: 'Thu', label: 'Thursday' },
  { value: 5, short: 'Fri', label: 'Friday' },
  { value: 6, short: 'Sat', label: 'Saturday' },
];

interface ScheduleConfiguratorProps {
  value: ExecutionScheduleConfig;
  onChange: (next: ExecutionScheduleConfig) => void;
  schedulerStatus?: SchedulerInfrastructureStatus | null;
  allowPastOnceMs?: boolean;
  compact?: boolean;
}

export function ScheduleConfigurator({
  value,
  onChange,
  schedulerStatus,
  allowPastOnceMs = false,
  compact = false,
}: ScheduleConfiguratorProps) {
  const hydrated = useHydrated();
  const browserTz = React.useMemo(
    () => (hydrated ? detectBrowserTimeZone() : 'UTC'),
    [hydrated]
  );
  const [defaultOnceMs, setDefaultOnceMs] = React.useState(0);
  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      setDefaultOnceMs(Date.now() + 60 * 60 * 1000);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const normalized = React.useMemo(
    () => normalizeScheduleConfig(value, value.timezone || browserTz),
    [value, browserTz]
  );

  const timezoneOptions = React.useMemo(() => {
    const set = new Set<string>(COMMON_IANA_TIMEZONES);
    if (browserTz) set.add(browserTz);
    if (normalized.timezone) set.add(normalized.timezone);
    return Array.from(set);
  }, [browserTz, normalized.timezone]);

  const validation = React.useMemo(
    () =>
      validateScheduleConfig(normalized, {
        allowPastOnceMs,
      }),
    [normalized, allowPastOnceMs]
  );

  const scheduleSpec = React.useMemo(
    () => buildExecutionScheduleSpecFromConfig(normalized),
    [normalized]
  );

  const nextRunMs = React.useMemo(() => {
    if (!validation.ok || normalized.mode === 'event_driven') return null;
    return computeNextRunAtMs(validation.config);
  }, [validation, normalized.mode]);

  const handleModeChange = (nextMode: ScheduleMode) => {
    const patch: Partial<ExecutionScheduleConfig> = {
      ...normalized,
      mode: nextMode,
    };
    if (nextMode === 'once' && !patch.runAtIso) {
      const oneHourAhead = Date.now() + 60 * 60 * 1000;
      patch.runAtIso = formatUtcMsToLocalInputValue(
        oneHourAhead,
        normalized.timezone
      );
    }
    if (nextMode === 'hourly' && patch.minuteOfHour === undefined) {
      patch.minuteOfHour = 0;
    }
    if (
      (nextMode === 'weekly' || nextMode === 'custom') &&
      (!patch.daysOfWeek || patch.daysOfWeek.length === 0)
    ) {
      patch.daysOfWeek = nextMode === 'weekly' ? [1] : [1, 3, 5];
    }
    if (nextMode === 'monthly' && patch.dayOfMonth === undefined) {
      patch.dayOfMonth = 1;
    }
    if (nextMode === 'custom' && !patch.customKind) {
      patch.customKind = 'interval';
      patch.intervalValue = patch.intervalValue ?? 4;
      patch.intervalUnit = patch.intervalUnit ?? 'hours';
    }
    onChange(normalizeScheduleConfig(patch, normalized.timezone));
  };

  const toggleWeekday = (day: number) => {
    const current = new Set(normalized.daysOfWeek ?? []);
    if (current.has(day)) {
      if (current.size <= 1) return; // keep at least 1 selected day
      current.delete(day);
    } else {
      current.add(day);
    }
    onChange(
      normalizeScheduleConfig(
        {
          ...normalized,
          daysOfWeek: Array.from(current).sort((a, b) => a - b),
        },
        normalized.timezone
      )
    );
  };

  return (
    <div className={cn('space-y-4', compact && 'space-y-3')}>
      {/* Mode + Time zone row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block space-y-1.5">
          <span className="text-[12px] font-semibold text-ink-muted">
            Trigger &amp; schedule type
          </span>
          <select
            aria-label="Schedule mode"
            value={normalized.mode}
            onChange={(e) => handleModeChange(e.target.value as ScheduleMode)}
            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-medium text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {MODE_LABELS.map((item) => (
              <option key={item.mode} value={item.mode}>
                {item.label}
              </option>
            ))}
          </select>
        </label>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-ink-muted">
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Time zone</span>
            </span>
            {browserTz && normalized.timezone !== browserTz && (
              <button
                type="button"
                onClick={() =>
                  onChange(
                    normalizeScheduleConfig(
                      { ...normalized, timezone: browserTz },
                      browserTz
                    )
                  )
                }
                className="text-[11px] font-semibold text-accent hover:underline cursor-pointer"
              >
                Use {browserTz}
              </button>
            )}
          </div>
          <select
            aria-label="Schedule time zone"
            value={normalized.timezone}
            onChange={(e) =>
              onChange(
                normalizeScheduleConfig(
                  { ...normalized, timezone: e.target.value },
                  e.target.value
                )
              )
            }
            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {timezoneOptions.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Mode-specific controls */}
      {normalized.mode === 'once' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Input
            type="datetime-local"
            label={`Run date & time (${normalized.timezone})`}
            value={
              normalized.runAtIso && normalized.runAtIso.length >= 16
                ? normalized.runAtIso.slice(0, 16)
                : formatUtcMsToLocalInputValue(
                    defaultOnceMs,
                    normalized.timezone
                  )
            }
            onChange={(e) =>
              onChange({
                ...normalized,
                runAtIso: e.target.value,
              })
            }
          />
          <div className="flex items-end pb-1">
            <p className="text-[12px] text-ink-secondary leading-relaxed">
              Executes once on the server job queue in your selected time zone and marks itself completed afterwards.
            </p>
          </div>
        </div>
      )}

      {normalized.mode === 'hourly' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1.5">
            <span className="text-[12px] font-semibold text-ink-muted">
              Minute past each hour
            </span>
            <select
              aria-label="Minute past each hour"
              value={String(normalized.minuteOfHour ?? 0)}
              onChange={(e) =>
                onChange({
                  ...normalized,
                  minuteOfHour: Number(e.target.value),
                })
              }
              className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink font-mono tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {Array.from({ length: 60 }, (_, idx) => (
                <option key={idx} value={String(idx)}>
                  :{String(idx).padStart(2, '0')} past the hour
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {(normalized.mode === 'daily' || normalized.mode === 'weekdays') && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Input
            type="time"
            label={`Run time (${normalized.timezone})`}
            value={normalized.timeOfDay ?? '09:00'}
            onChange={(e) =>
              onChange({
                ...normalized,
                timeOfDay: e.target.value || '09:00',
              })
            }
          />
        </div>
      )}

      {normalized.mode === 'weekly' && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <span className="block text-[12px] font-semibold text-ink-muted">
              Days of week
            </span>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_BUTTONS.map((wd) => {
                const selected = (normalized.daysOfWeek ?? [1]).includes(wd.value);
                return (
                  <button
                    key={wd.value}
                    type="button"
                    aria-pressed={selected}
                    aria-label={wd.label}
                    onClick={() => toggleWeekday(wd.value)}
                    className={cn(
                      'min-h-[40px] min-w-[46px] rounded-lg border px-2.5 text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation',
                      selected
                        ? 'border-accent bg-surface-accent text-accent'
                        : 'border-border-strong bg-surface text-ink-secondary hover:bg-surface-subtle hover:text-ink'
                    )}
                  >
                    {wd.short}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="max-w-[240px]">
            <Input
              type="time"
              label={`Run time (${normalized.timezone})`}
              value={normalized.timeOfDay ?? '09:00'}
              onChange={(e) =>
                onChange({
                  ...normalized,
                  timeOfDay: e.target.value || '09:00',
                })
              }
            />
          </div>
        </div>
      )}

      {normalized.mode === 'monthly' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1.5">
            <span className="text-[12px] font-semibold text-ink-muted">
              Day of month
            </span>
            <select
              aria-label="Day of month"
              value={String(normalized.dayOfMonth ?? 1)}
              onChange={(e) =>
                onChange({
                  ...normalized,
                  dayOfMonth: Number(e.target.value),
                })
              }
              className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink font-mono tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={String(day)}>
                  Day {day}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-ink-muted">
              Shorter months run automatically on the last day of the month.
            </p>
          </label>
          <Input
            type="time"
            label={`Run time (${normalized.timezone})`}
            value={normalized.timeOfDay ?? '09:00'}
            onChange={(e) =>
              onChange({
                ...normalized,
                timeOfDay: e.target.value || '09:00',
              })
            }
          />
        </div>
      )}

      {normalized.mode === 'custom' && (
        <div className="space-y-3 rounded-xl border border-border bg-paper-muted/40 p-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {(
              [
                { kind: 'interval', label: 'Repeat every N' },
                { kind: 'days_of_week', label: 'Specific weekdays' },
                { kind: 'cron', label: 'Cron expression' },
              ] as const
            ).map((sub) => {
              const active = (normalized.customKind ?? 'interval') === sub.kind;
              return (
                <button
                  key={sub.kind}
                  type="button"
                  onClick={() => {
                    const nextKind = sub.kind as CustomScheduleKind;
                    onChange(
                      normalizeScheduleConfig(
                        {
                          ...normalized,
                          customKind: nextKind,
                          ...(nextKind === 'interval' && !normalized.intervalValue
                            ? { intervalValue: 4, intervalUnit: 'hours' }
                            : {}),
                          ...(nextKind === 'days_of_week' &&
                          (!normalized.daysOfWeek ||
                            normalized.daysOfWeek.length === 0)
                            ? { daysOfWeek: [1, 3, 5] }
                            : {}),
                          ...(nextKind === 'cron' && !normalized.cronExpression
                            ? { cronExpression: '0 9 * * 1-5' }
                            : {}),
                        },
                        normalized.timezone
                      )
                    );
                  }}
                  className={cn(
                    'min-h-[40px] rounded-lg border px-3 text-[12px] font-semibold transition-colors cursor-pointer',
                    active
                      ? 'border-accent bg-surface-accent text-accent'
                      : 'border-border-strong bg-surface text-ink-secondary hover:text-ink'
                  )}
                >
                  {sub.label}
                </button>
              );
            })}
          </div>

          {(normalized.customKind ?? 'interval') === 'interval' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Input
                type="number"
                min={normalized.intervalUnit === 'minutes' ? 5 : 1}
                max={365}
                label="Repeat every"
                value={String(normalized.intervalValue ?? 4)}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  onChange({
                    ...normalized,
                    intervalValue: Number.isFinite(val) ? val : 1,
                  });
                }}
              />
              <label className="block space-y-1.5">
                <span className="text-[12px] font-semibold text-ink-muted">
                  Unit
                </span>
                <select
                  aria-label="Interval unit"
                  value={normalized.intervalUnit ?? 'hours'}
                  onChange={(e) => {
                    const unit = e.target.value as CustomIntervalUnit;
                    const minVal = unit === 'minutes' ? 5 : 1;
                    onChange({
                      ...normalized,
                      intervalUnit: unit,
                      intervalValue: Math.max(
                        minVal,
                        normalized.intervalValue ?? (unit === 'minutes' ? 15 : 4)
                      ),
                    });
                  }}
                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <option value="minutes">Minutes (min 5)</option>
                  <option value="hours">Hours</option>
                  <option value="days">Days</option>
                </select>
              </label>
              {normalized.intervalUnit === 'days' && (
                <Input
                  type="time"
                  label={`Run time (${normalized.timezone})`}
                  value={normalized.timeOfDay ?? '09:00'}
                  onChange={(e) =>
                    onChange({
                      ...normalized,
                      timeOfDay: e.target.value || '09:00',
                    })
                  }
                />
              )}
            </div>
          )}

          {normalized.customKind === 'days_of_week' && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAY_BUTTONS.map((wd) => {
                  const selected = (normalized.daysOfWeek ?? [1, 3, 5]).includes(
                    wd.value
                  );
                  return (
                    <button
                      key={wd.value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleWeekday(wd.value)}
                      className={cn(
                        'min-h-[40px] min-w-[46px] rounded-lg border px-2.5 text-[12px] font-semibold transition-colors cursor-pointer',
                        selected
                          ? 'border-accent bg-surface-accent text-accent'
                          : 'border-border-strong bg-surface text-ink-secondary hover:text-ink'
                      )}
                    >
                      {wd.short}
                    </button>
                  );
                })}
              </div>
              <div className="max-w-[240px]">
                <Input
                  type="time"
                  label={`Run time (${normalized.timezone})`}
                  value={normalized.timeOfDay ?? '09:00'}
                  onChange={(e) =>
                    onChange({
                      ...normalized,
                      timeOfDay: e.target.value || '09:00',
                    })
                  }
                />
              </div>
            </div>
          )}

          {normalized.customKind === 'cron' && (
            <div className="space-y-1.5">
              <Input
                type="text"
                label="5-field cron expression (minute hour day month weekday)"
                placeholder="0 9 * * 1-5"
                value={normalized.cronExpression ?? ''}
                onChange={(e) =>
                  onChange({
                    ...normalized,
                    cronExpression: e.target.value,
                  })
                }
                className="font-mono text-[13px]"
              />
              <p className="text-[11px] text-ink-muted">
                Evaluated in <span className="font-semibold">{normalized.timezone}</span>. Example: <code className="font-mono">30 18 * * 1-5</code> runs weekdays at 6:30 PM.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Validation error or Next Run summary */}
      {!validation.ok ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/5 px-3 py-2.5 text-[12px] text-danger font-medium"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{validation.error}</span>
        </div>
      ) : (
        <div className="rounded-lg border border-border bg-paper-muted/45 px-3.5 py-2.5 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink">
              <CalendarClock className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>{scheduleSpec.intervalLabel}</span>
            </span>
            {normalized.mode !== 'event_driven' && nextRunMs !== null && (
              <span className="font-mono text-[12px] tabular-nums text-sage font-semibold">
                Next run: {formatScheduledDateTime(nextRunMs, normalized.timezone)}
              </span>
            )}
          </div>
          <p className="text-[12px] text-ink-secondary leading-relaxed">
            {scheduleSpec.frequencySummary}
          </p>
        </div>
      )}

      {/* Honest scheduler infrastructure notice when timed schedule is selected */}
      {normalized.mode !== 'event_driven' &&
        schedulerStatus &&
        !schedulerStatus.enabled && (
          <div className="flex items-start gap-2.5 rounded-lg border border-accent/35 bg-surface-accent/55 px-3.5 py-2.5 text-[12px] text-ink-secondary">
            <AlertTriangle
              className="h-4 w-4 text-accent shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <p className="font-semibold text-ink">{schedulerStatus.headline}</p>
              <p className="leading-relaxed">{schedulerStatus.detail}</p>
            </div>
          </div>
        )}
    </div>
  );
}
