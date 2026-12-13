'use client';

import * as React from 'react';
import {
  AlertTriangle,
  Bell,
  Calendar,
  CalendarCheck2,
  CalendarClock,
  CalendarX2,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Repeat,
  ShieldAlert,
  Sparkles,
  Users,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { TouchCheckbox } from '@/components/ui/MotionPrimitives';
import type {
  CalendarPreviewPlan,
  CalendarRecurringScope,
  CalendarReportSummary,
  CalendarSendUpdatesMode,
  CalendarUserDecision,
} from '@/lib/engine/calendar-types';

export interface CalendarDecisionSubmissionItem {
  opId: string;
  action: 'apply' | 'skip';
  chosenSlotId?: string;
  sendUpdates?: CalendarSendUpdatesMode;
  recurringScope?: CalendarRecurringScope;
}

interface CalendarExecutionPreviewProps {
  executionId: string;
  calendarPreview?: CalendarPreviewPlan;
  calendarReport?: CalendarReportSummary;
  calendarUserDecisions?: Record<string, CalendarUserDecision>;
  canApprove?: boolean;
  busy?: boolean;
  onSubmitCalendarDecisions?: (
    executionId: string,
    decisions: CalendarDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
}

function getOpKindMeta(
  kind: CalendarPreviewPlan['operations'][number]['kind']
): { label: string; toneClass: string } {
  switch (kind) {
    case 'create':
      return { label: 'Create event', toneClass: 'text-sage' };
    case 'update':
      return { label: 'Reschedule / Update', toneClass: 'text-accent' };
    case 'cancel':
      return { label: 'Cancel event', toneClass: 'text-danger' };
    case 'set_reminders':
      return { label: 'Set reminder', toneClass: 'text-ink-secondary' };
  }
}

export function CalendarExecutionPreviewSection({
  executionId,
  calendarPreview,
  calendarReport,
  calendarUserDecisions,
  canApprove = false,
  busy = false,
  onSubmitCalendarDecisions,
}: CalendarExecutionPreviewProps) {
  const [selectedMap, setSelectedMap] = React.useState<Record<string, boolean>>(
    {}
  );
  const [slotChoiceMap, setSlotChoiceMap] = React.useState<
    Record<string, string>
  >({});
  const [sendUpdatesMap, setSendUpdatesMap] = React.useState<
    Record<string, CalendarSendUpdatesMode>
  >({});
  const [recurringScopeMap, setRecurringScopeMap] = React.useState<
    Record<string, CalendarRecurringScope>
  >({});

  if (!calendarPreview && !calendarReport) {
    return null;
  }

  const timeZone =
    calendarReport?.timeZone ?? calendarPreview?.timeZone ?? 'Local time';
  const calendarName =
    calendarReport?.calendarName ??
    calendarPreview?.calendarName ??
    'Primary calendar';
  const accountEmail =
    calendarReport?.calendarAccountEmail ??
    calendarPreview?.calendarAccountEmail;

  const upcomingEvents =
    calendarReport?.upcomingEvents ?? calendarPreview?.upcomingEvents ?? [];
  const conflicts =
    calendarReport?.conflicts ?? calendarPreview?.conflicts ?? [];
  const suggestedSlots =
    calendarReport?.suggestedSlots ?? calendarPreview?.suggestedSlots ?? [];
  const availability =
    calendarReport?.availability ?? calendarPreview?.availability;
  const operations = calendarPreview?.operations ?? [];
  const appliedChanges = calendarReport?.appliedChanges ?? [];
  const planScope = calendarPreview?.planHash || calendarPreview?.planId || 'cal';

  const isOpSelected = (op: CalendarPreviewPlan['operations'][number]) => {
    const key = `${planScope}:${op.opId}`;
    if (key in selectedMap) return selectedMap[key];
    const saved = calendarUserDecisions?.[op.opId];
    if (saved) return saved.action === 'apply';
    return op.selected;
  };

  const getChosenSlotId = (op: CalendarPreviewPlan['operations'][number]) => {
    const key = `${planScope}:${op.opId}`;
    if (key in slotChoiceMap) return slotChoiceMap[key];
    return calendarUserDecisions?.[op.opId]?.chosenSlotId || '';
  };

  const getSendUpdates = (
    op: CalendarPreviewPlan['operations'][number]
  ): CalendarSendUpdatesMode => {
    const key = `${planScope}:${op.opId}`;
    return (
      sendUpdatesMap[key] ??
      calendarUserDecisions?.[op.opId]?.sendUpdates ??
      op.sendUpdates
    );
  };

  const getRecurringScope = (
    op: CalendarPreviewPlan['operations'][number]
  ): CalendarRecurringScope => {
    const key = `${planScope}:${op.opId}`;
    return (
      recurringScopeMap[key] ??
      calendarUserDecisions?.[op.opId]?.recurringScope ??
      op.recurringScope
    );
  };

  const selectedCount = operations.filter((op) => isOpSelected(op)).length;
  const hasBlockedSelectedOp = operations.some((op) => {
    if (!isOpSelected(op)) return false;
    if (op.kind !== 'create' && op.kind !== 'update') return false;
    const chosenSlot = getChosenSlotId(op);
    return op.availabilityStatus !== 'available' && !chosenSlot;
  });

  const handleSubmit = (approveAndResume: boolean) => {
    if (!onSubmitCalendarDecisions || operations.length === 0) return;
    const decisions: CalendarDecisionSubmissionItem[] = operations.map((op) => {
      const chosenSlotId = getChosenSlotId(op);
      return {
        opId: op.opId,
        action: isOpSelected(op) ? 'apply' : 'skip',
        ...(chosenSlotId ? { chosenSlotId } : {}),
        sendUpdates: getSendUpdates(op),
        ...(op.isRecurring ? { recurringScope: getRecurringScope(op) } : {}),
      };
    });
    void onSubmitCalendarDecisions(executionId, decisions, approveAndResume);
  };

  return (
    <div className="space-y-3">
      {/* Header Summary Banner */}
      <div className="rounded-xl border border-border bg-paper-muted/40 p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
            <span className="text-[13px] font-semibold text-ink">
              {calendarName}
            </span>
            {accountEmail && (
              <span className="text-[12px] text-ink-muted">({accountEmail})</span>
            )}
          </div>
          <span className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-mono text-ink-secondary">
            <Clock className="h-3 w-3 text-accent" aria-hidden="true" />
            {timeZone}
          </span>
        </div>

        <p className="text-[13px] text-ink-secondary leading-relaxed">
          {calendarReport?.summary || calendarPreview?.summary}
        </p>

        <div className="flex flex-wrap gap-3 pt-0.5 text-[12px] text-ink-muted tabular-nums">
          <span>{upcomingEvents.length} upcoming meeting(s)</span>
          <span className={conflicts.length > 0 ? 'text-accent font-medium' : ''}>
            {conflicts.length} conflict(s)
          </span>
          <span>{suggestedSlots.length} open slot(s)</span>
          {calendarPreview && (
            <span className="text-sage font-medium">
              FreeBusy availability checked
            </span>
          )}
        </div>
      </div>

      {/* Availability Check Details */}
      {availability && (
        <div
          className={cn(
            'rounded-xl border p-3.5 space-y-1.5',
            availability.isProposedSlotAvailable
              ? 'border-sage/30 bg-surface-sage/30'
              : 'border-accent/40 bg-surface-subtle/50'
          )}
        >
          <div className="flex items-center gap-2">
            {availability.isProposedSlotAvailable ? (
              <CalendarCheck2 className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
            ) : (
              <ShieldAlert className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
            )}
            <span className="text-[12px] font-semibold uppercase tracking-wide text-ink">
              Availability &amp; Working-Hours Check
            </span>
          </div>
          <p className="text-[13px] text-ink-secondary leading-relaxed">
            {availability.summary}
          </p>
        </div>
      )}

      {/* Warnings */}
      {calendarPreview && calendarPreview.warnings.length > 0 && (
        <div className="rounded-xl border border-accent/35 bg-canvas/80 p-3 space-y-1">
          {calendarPreview.warnings.map((warn, idx) => (
            <p
              key={`${idx}-${warn.slice(0, 20)}`}
              className="flex items-start gap-2 text-[12px] text-ink-secondary"
            >
              <AlertTriangle
                className="h-3.5 w-3.5 text-accent shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <span>{warn}</span>
            </p>
          ))}
        </div>
      )}

      {/* Planned Mutations Requiring Approval */}
      {operations.length > 0 && (
        <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
          <div className="px-3.5 py-2.5 bg-paper-muted/35 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-ink">
              Proposed Google Calendar changes ({selectedCount}/{operations.length} selected)
            </span>
            <span className="text-[11px] text-ink-muted">
              Nothing changes until you approve
            </span>
          </div>

          {operations.map((op) => {
            const selected = isOpSelected(op);
            const chosenSlotId = getChosenSlotId(op);
            const sendUpdates = getSendUpdates(op);
            const recurringScope = getRecurringScope(op);
            const kindMeta = getOpKindMeta(op.kind);
            const slotNeedsResolution =
              (op.kind === 'create' || op.kind === 'update') &&
              op.availabilityStatus !== 'available' &&
              !chosenSlotId;

            const chosenSlotObj = chosenSlotId
              ? op.alternativeSlots.find((s) => s.slotId === chosenSlotId) ??
                suggestedSlots.find((s) => s.slotId === chosenSlotId)
              : undefined;

            return (
              <div key={op.opId} className="p-3.5 space-y-3">
                <div className="flex items-start gap-2.5">
                  {canApprove && (
                    <TouchCheckbox
                      checked={selected}
                      disabled={busy}
                      onChange={(checked) =>
                        setSelectedMap((prev) => ({
                          ...prev,
                          [`${planScope}:${op.opId}`]: checked,
                        }))
                      }
                      className="-mt-1 -ml-1"
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-ink">
                        {op.proposedTitle}
                      </span>
                      <span className={cn('text-[11px] font-semibold', kindMeta.toneClass)}>
                        {kindMeta.label}
                      </span>
                    </div>

                    {op.currentLocalRangeLabel && (
                      <p className="text-[12px] text-ink-muted">
                        Current time: {op.currentLocalRangeLabel}
                      </p>
                    )}

                    {(chosenSlotObj?.localLabel || op.proposedLocalRangeLabel) && (
                      <p className="text-[12px] font-medium text-ink-secondary">
                        {op.kind === 'update' ? 'New time: ' : 'Proposed time: '}
                        {chosenSlotObj?.localLabel ?? op.proposedLocalRangeLabel}
                      </p>
                    )}

                    <p
                      className={cn(
                        'text-[12px]',
                        slotNeedsResolution ? 'text-danger font-medium' : 'text-ink-muted'
                      )}
                    >
                      {chosenSlotObj
                        ? `Verified open slot selected (${chosenSlotObj.localLabel}).`
                        : op.availabilitySummary}
                    </p>

                    <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11px] text-ink-muted">
                      <span className="inline-flex items-center gap-1">
                        <Bell className="h-3 w-3" aria-hidden="true" />
                        {op.reminders.useDefault
                          ? 'Default calendar reminders'
                          : op.reminders.overrides
                              .map((r) => `${r.minutes}m (${r.method})`)
                              .join(', ')}
                      </span>
                      {op.attendees.length > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <Users className="h-3 w-3" aria-hidden="true" />
                          {op.attendees.length} attendee(s)
                        </span>
                      )}
                      {op.isRecurring && (
                        <span className="inline-flex items-center gap-1 text-accent font-medium">
                          <Repeat className="h-3 w-3" aria-hidden="true" />
                          Recurring meeting
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Alternative Open Slot Picker when requested or when conflict detected */}
                {canApprove &&
                  (op.kind === 'create' || op.kind === 'update') &&
                  op.alternativeSlots.length > 0 && (
                    <div className="rounded-lg border border-border bg-canvas/70 p-2.5 space-y-1.5">
                      <p className="text-[11px] font-semibold text-ink-muted">
                        {op.availabilityStatus !== 'available'
                          ? 'Select an available conflict-free slot:'
                          : 'Or switch to another open slot:'}
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        {op.alternativeSlots.slice(0, 4).map((slot) => {
                          const active = chosenSlotId === slot.slotId;
                          return (
                            <button
                              key={slot.slotId}
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                const key = `${planScope}:${op.opId}`;
                                setSlotChoiceMap((prev) => ({
                                  ...prev,
                                  [key]: active ? '' : slot.slotId,
                                }));
                                if (!active) {
                                  setSelectedMap((prev) => ({
                                    ...prev,
                                    [key]: true,
                                  }));
                                }
                              }}
                              className={cn(
                                'text-left rounded-lg border px-2.5 py-2 text-[12px] transition-colors cursor-pointer',
                                active
                                  ? 'border-accent bg-surface-sage/50 text-ink font-semibold'
                                  : 'border-border bg-surface text-ink-secondary hover:border-border-strong'
                              )}
                            >
                              {slot.localLabel}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                {/* Recurring Scope & Attendee Notification Controls */}
                {canApprove && (op.isRecurring || op.attendees.length > 0) && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    {op.isRecurring && (
                      <label className="block space-y-1">
                        <span className="text-[11px] font-semibold text-ink-muted">
                          Recurring event scope
                        </span>
                        <select
                          value={recurringScope}
                          disabled={busy}
                          onChange={(e) =>
                            setRecurringScopeMap((prev) => ({
                              ...prev,
                              [`${planScope}:${op.opId}`]: e.target
                                .value as CalendarRecurringScope,
                            }))
                          }
                          className="w-full min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[12px] text-ink"
                        >
                          <option value="single_instance">
                            This occurrence only (recommended)
                          </option>
                          <option value="series">Entire recurring series</option>
                        </select>
                      </label>
                    )}

                    {op.attendees.length > 0 && op.kind !== 'set_reminders' && (
                      <label className="block space-y-1">
                        <span className="text-[11px] font-semibold text-ink-muted">
                          Attendee notifications
                        </span>
                        <select
                          value={sendUpdates}
                          disabled={busy}
                          onChange={(e) =>
                            setSendUpdatesMap((prev) => ({
                              ...prev,
                              [`${planScope}:${op.opId}`]: e.target
                                .value as CalendarSendUpdatesMode,
                            }))
                          }
                          className="w-full min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[12px] text-ink"
                        >
                          <option value="all">Notify all attendees</option>
                          <option value="externalOnly">
                            Notify external guests only
                          </option>
                          <option value="none">Do not send notifications</option>
                        </select>
                      </label>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {canApprove && onSubmitCalendarDecisions && (
            <div className="p-3 bg-paper-muted/35 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] text-ink-secondary">
                {hasBlockedSelectedOp
                  ? 'Pick a conflict-free time slot above or uncheck conflicted changes before applying.'
                  : `${selectedCount} change(s) ready to apply to Google Calendar.`}
              </p>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || hasBlockedSelectedOp}
                leftIcon={<Check className="h-3.5 w-3.5" />}
                onClick={() => handleSubmit(true)}
              >
                {selectedCount > 0
                  ? 'Approve & apply to Google Calendar'
                  : 'Skip & complete run'}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Applied Changes Ledger */}
      {appliedChanges.length > 0 && (
        <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
          <div className="px-3.5 py-2.5 bg-paper-muted/35 flex items-center justify-between">
            <span className="text-[12px] font-semibold text-ink">
              Recorded Calendar Changes ({appliedChanges.length})
            </span>
          </div>
          {appliedChanges.map((item) => (
            <div
              key={`${item.opId}-${item.eventId || 'none'}`}
              className="p-3 flex flex-wrap items-center justify-between gap-2 text-[12px]"
            >
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2">
                  {item.status === 'applied' ? (
                    <CheckCircle2
                      className="h-3.5 w-3.5 text-sage shrink-0"
                      aria-hidden="true"
                    />
                  ) : item.status === 'failed' ? (
                    <CalendarX2
                      className="h-3.5 w-3.5 text-danger shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <Clock
                      className="h-3.5 w-3.5 text-ink-muted shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <span className="font-semibold text-ink">{item.title}</span>
                  <span className="text-ink-muted capitalize">({item.kind.replace('_', ' ')})</span>
                </div>
                {item.localRangeLabel && (
                  <p className="text-ink-secondary pl-5">{item.localRangeLabel}</p>
                )}
                {item.reminderSummary && (
                  <p className="text-ink-muted pl-5">Reminders: {item.reminderSummary}</p>
                )}
                {item.attendeesNotified > 0 && (
                  <p className="text-ink-muted pl-5">
                    Notified {item.attendeesNotified} attendee(s) ({item.sendUpdates})
                  </p>
                )}
                {item.error && (
                  <p className="text-danger pl-5 font-medium">{item.error}</p>
                )}
              </div>
              {item.htmlLink && (
                <a
                  href={item.htmlLink}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline shrink-0"
                >
                  <span>Open event</span>
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Conflicts Detected */}
      {conflicts.length > 0 && (
        <div className="rounded-xl border border-accent/35 bg-surface divide-y divide-border overflow-hidden">
          <div className="px-3.5 py-2.5 bg-paper-muted/35">
            <span className="text-[12px] font-semibold text-ink">
              Scheduling Conflicts &amp; Buffer Alerts ({conflicts.length})
            </span>
          </div>
          {conflicts.map((conf) => (
            <div key={conf.conflictId} className="p-3 space-y-1 text-[12px]">
              <p className="font-medium text-ink">{conf.summary}</p>
              <div className="flex flex-wrap gap-3 text-ink-muted">
                <span>
                  {conf.kind === 'overlap'
                    ? `${conf.overlapMinutes}m overlap`
                    : `${conf.gapMinutes}m gap (needs ${conf.bufferMinutesRequired}m)`}
                </span>
                {conf.isRecurringInvolved && (
                  <span className="text-accent font-medium">
                    Includes recurring event
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Suggested Open Slots */}
      {suggestedSlots.length > 0 && operations.length === 0 && (
        <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
          <div className="px-3.5 py-2.5 bg-paper-muted/35 flex items-center gap-2">
            <Sparkles className="h-3.5 w-3.5 text-sage" aria-hidden="true" />
            <span className="text-[12px] font-semibold text-ink">
              Suggested Available Time Slots ({timeZone})
            </span>
          </div>
          <div className="p-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
            {suggestedSlots.map((slot) => (
              <div
                key={slot.slotId}
                className="rounded-lg border border-border bg-canvas/60 px-3 py-2 text-[12px]"
              >
                <p className="font-semibold text-ink">{slot.localLabel}</p>
                <p className="text-[11px] text-ink-muted">{slot.durationMinutes} min open</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Upcoming Meetings List */}
      {upcomingEvents.length > 0 && (
        <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
          <div className="px-3.5 py-2.5 bg-paper-muted/35 flex items-center justify-between">
            <span className="text-[12px] font-semibold text-ink">
              Upcoming Meetings ({upcomingEvents.length})
            </span>
            <CalendarClock className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
          </div>
          {upcomingEvents.slice(0, 10).map((ev) => (
            <div
              key={ev.id}
              className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px]"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-ink truncate">
                    {ev.summary}
                  </span>
                  {ev.isRecurring && (
                    <span className="text-[11px] text-ink-muted inline-flex items-center gap-0.5">
                      <Repeat className="h-3 w-3" aria-hidden="true" />
                      Recurring
                    </span>
                  )}
                </div>
                <p className="text-ink-secondary">
                  {ev.localRangeLabel || ev.startIso}
                  {ev.attendeeCount > 0 ? ` · ${ev.attendeeCount} attendee(s)` : ''}
                </p>
              </div>
              {ev.htmlLink && (
                <a
                  href={ev.htmlLink}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline shrink-0"
                >
                  <span>Open</span>
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
