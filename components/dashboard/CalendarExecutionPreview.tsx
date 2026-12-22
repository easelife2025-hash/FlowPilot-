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
  Mail,
  Repeat,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
  Users,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { TouchCheckbox } from '@/components/ui/MotionPrimitives';
import { sanitizeExternalHttpsUrl } from '@/lib/assistant/types';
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
  confirmed?: boolean;
  sendUpdates?: CalendarSendUpdatesMode;
  recurringScope?: CalendarRecurringScope;
}

export interface CalendarDecisionExtraPayload {
  clarifiedDateRange?: {
    startDate: string;
    endDate?: string;
  };
  replyDraftAction?: 'save_draft' | 'approve_send' | 'skip';
  editedReplySubject?: string;
  editedReplyBody?: string;
  confirmEventSlotId?: string;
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
    approveAndResume: boolean,
    extra?: CalendarDecisionExtraPayload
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
  const [clarifyStartMap, setClarifyStartMap] = React.useState<
    Record<string, string>
  >({});
  const [clarifyEndMap, setClarifyEndMap] = React.useState<
    Record<string, string>
  >({});
  const [replySubjectMap, setReplySubjectMap] = React.useState<
    Record<string, string>
  >({});
  const [replyBodyMap, setReplyBodyMap] = React.useState<
    Record<string, string>
  >({});
  const [confirmSlotMap, setConfirmSlotMap] = React.useState<
    Record<string, string>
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
  const emailRequest =
    calendarReport?.emailSchedulingRequest ??
    calendarPreview?.emailSchedulingRequest;
  const replyDraft =
    calendarReport?.replyDraft ?? calendarPreview?.replyDraft;
  const clarificationNeeded = Boolean(calendarPreview?.clarificationNeeded);
  const clarificationPrompt =
    calendarPreview?.clarificationPrompt ??
    emailRequest?.clarificationQuestion ??
    '';
  const eventConfirmed = Boolean(calendarPreview?.eventConfirmed);
  const planScope = calendarPreview?.planHash || calendarPreview?.planId || 'cal';
  const draftKey = `${planScope}:${replyDraft?.createdAtMs ?? 0}:${replyDraft?.status ?? 'none'}`;

  const clarifyStartValue = clarifyStartMap[planScope] ?? '';
  const clarifyEndValue = clarifyEndMap[planScope] ?? '';
  const replySubjectValue =
    replySubjectMap[draftKey] ?? replyDraft?.subject ?? '';
  const replyBodyValue =
    replyBodyMap[draftKey] ?? replyDraft?.bodyText ?? '';

  const firstCreateOp = operations.find((op) => op.kind === 'create');
  const chosenSchedulingSlotId =
    confirmSlotMap[planScope] ??
    (firstCreateOp ? calendarUserDecisions?.[firstCreateOp.opId]?.chosenSlotId : undefined) ??
    suggestedSlots.find((s) => s.selected)?.slotId ??
    '';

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
    if (op.kind === 'create' && confirmSlotMap[planScope]) {
      return confirmSlotMap[planScope];
    }
    return calendarUserDecisions?.[op.opId]?.chosenSlotId || op.confirmedSlotId || '';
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
  const hasBlockedSelectedOp =
    clarificationNeeded ||
    operations.some((op) => {
      if (!isOpSelected(op)) return false;
      if (op.kind !== 'create' && op.kind !== 'update') return false;
      const chosenSlot = getChosenSlotId(op);
      if (op.requiresTimeConfirmation && !chosenSlot && !eventConfirmed) {
        return true;
      }
      return op.availabilityStatus !== 'available' && !chosenSlot;
    });

  const handleSubmit = (approveAndResume: boolean) => {
    if (!onSubmitCalendarDecisions || operations.length === 0) return;
    const decisions: CalendarDecisionSubmissionItem[] = operations.map((op) => {
      const chosenSlotId = getChosenSlotId(op);
      const selected = isOpSelected(op);
      return {
        opId: op.opId,
        action: selected ? 'apply' : 'skip',
        ...(chosenSlotId ? { chosenSlotId } : {}),
        ...(op.requiresTimeConfirmation && selected && chosenSlotId
          ? { confirmed: true }
          : {}),
        sendUpdates: getSendUpdates(op),
        ...(op.isRecurring ? { recurringScope: getRecurringScope(op) } : {}),
      };
    });
    const confirmSlotForResume =
      approveAndResume &&
      firstCreateOp?.requiresTimeConfirmation &&
      getChosenSlotId(firstCreateOp)
        ? getChosenSlotId(firstCreateOp)
        : undefined;
    void onSubmitCalendarDecisions(
      executionId,
      decisions,
      approveAndResume,
      confirmSlotForResume ? { confirmEventSlotId: confirmSlotForResume } : undefined
    );
  };

  const handleClarifyDateSubmit = () => {
    if (!onSubmitCalendarDecisions || !clarifyStartValue) return;
    void onSubmitCalendarDecisions(executionId, [], false, {
      clarifiedDateRange: {
        startDate: clarifyStartValue,
        ...(clarifyEndValue ? { endDate: clarifyEndValue } : {}),
      },
    });
  };

  const handleReplyAction = (action: 'save_draft' | 'approve_send' | 'skip') => {
    if (!onSubmitCalendarDecisions) return;
    void onSubmitCalendarDecisions(executionId, [], false, {
      replyDraftAction: action,
      ...(replySubjectValue.trim()
        ? { editedReplySubject: replySubjectValue.trim() }
        : {}),
      ...(replyBodyValue.trim()
        ? { editedReplyBody: replyBodyValue.trim() }
        : {}),
    });
  };

  const handleConfirmSlotAndCreate = () => {
    if (!onSubmitCalendarDecisions || !chosenSchedulingSlotId) return;
    const decisions: CalendarDecisionSubmissionItem[] = firstCreateOp
      ? [
          {
            opId: firstCreateOp.opId,
            action: 'apply',
            chosenSlotId: chosenSchedulingSlotId,
            confirmed: true,
            sendUpdates: getSendUpdates(firstCreateOp),
          },
        ]
      : [];
    void onSubmitCalendarDecisions(executionId, decisions, true, {
      confirmEventSlotId: chosenSchedulingSlotId,
    });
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

      {/* Incoming Email Meeting Request */}
      {emailRequest && (
        <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Mail className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
              <span className="text-[12px] font-semibold uppercase tracking-wide text-ink">
                Detected Gmail Meeting Request
              </span>
            </div>
            <span className="text-[11px] font-mono text-ink-muted">
              {emailRequest.extractedVia === 'gemini_ai' ? 'AI extracted' : 'Structured match'}
            </span>
          </div>
          <div className="space-y-1 text-[12px]">
            <p className="text-ink font-medium">
              From: <span className="font-normal text-ink-secondary">{emailRequest.from}</span>
            </p>
            <p className="text-ink font-medium">
              Subject: <span className="font-normal text-ink-secondary">{emailRequest.subject}</span>
            </p>
            <p className="text-ink-muted tabular-nums">
              Topic: {emailRequest.requestedTitle || emailRequest.subject}
              {emailRequest.requestedDateText ? ` · Timing: ${emailRequest.requestedDateText}` : ''}
              {` · Duration: ${emailRequest.requestedDurationMinutes} min (${
                emailRequest.durationSource === 'extracted' ? 'from email' : 'your default'
              })`}
              {` · Zone: ${timeZone}`}
            </p>
            {emailRequest.senderTimeZoneMention && (
              <p className="text-[11px] text-ink-muted">
                Sender mentioned timezone: {emailRequest.senderTimeZoneMention} (slots computed in {timeZone}).
              </p>
            )}
          </div>
        </div>
      )}

      {/* Ambiguous Date Clarification Gate */}
      {clarificationNeeded && (
        <div className="rounded-xl border border-accent/45 bg-surface-subtle/40 p-3.5 space-y-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-accent shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1 min-w-0 flex-1">
              <p className="text-[12px] font-semibold uppercase tracking-wide text-ink">
                Date Clarification Required
              </p>
              <p className="text-[13px] text-ink-secondary leading-relaxed">
                {clarificationPrompt ||
                  'Please pick the target meeting date or date range so FlowPilot can check your availability.'}
              </p>
              {emailRequest?.ambiguityReason && (
                <p className="text-[11px] text-ink-muted">
                  Reason: {emailRequest.ambiguityReason}
                </p>
              )}
            </div>
          </div>

          {canApprove && onSubmitCalendarDecisions && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
              <label className="block space-y-1">
                <span className="text-[11px] font-semibold text-ink-muted">
                  Start date ({timeZone})
                </span>
                <input
                  type="date"
                  value={clarifyStartValue}
                  disabled={busy}
                  onChange={(e) =>
                    setClarifyStartMap((prev) => ({
                      ...prev,
                      [planScope]: e.target.value,
                    }))
                  }
                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[12px] text-ink"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] font-semibold text-ink-muted">
                  End date (optional)
                </span>
                <input
                  type="date"
                  value={clarifyEndValue}
                  min={clarifyStartValue || undefined}
                  disabled={busy}
                  onChange={(e) =>
                    setClarifyEndMap((prev) => ({
                      ...prev,
                      [planScope]: e.target.value,
                    }))
                  }
                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[12px] text-ink"
                />
              </label>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || !clarifyStartValue}
                onClick={handleClarifyDateSubmit}
                className="min-h-[44px]"
              >
                Find available times
              </Button>
            </div>
          )}
        </div>
      )}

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
                {clarificationNeeded
                  ? 'Clarify the ambiguous date above before confirming a calendar time.'
                  : hasBlockedSelectedOp
                    ? 'Select and confirm an available time slot above (or uncheck conflicted changes) before creating the event.'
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
                className="min-h-[44px]"
              >
                {selectedCount > 0
                  ? 'Approve & apply to Google Calendar'
                  : 'Skip & complete run'}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Gmail Reply Draft Approval */}
      {replyDraft && (
        <div className="rounded-xl border border-border bg-surface p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Mail className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
              <span className="text-[12px] font-semibold uppercase tracking-wide text-ink">
                Reply Draft &amp; Send Approval
              </span>
            </div>
            <span
              className={cn(
                'text-[11px] font-semibold',
                replyDraft.status === 'sent'
                  ? 'text-sage'
                  : replyDraft.status === 'skipped'
                    ? 'text-ink-muted'
                    : 'text-accent'
              )}
            >
              {replyDraft.status === 'draft_saved_in_gmail'
                ? 'Saved in Gmail Drafts (not sent)'
                : replyDraft.status === 'sent'
                  ? 'Reply sent via Gmail'
                  : replyDraft.status === 'skipped'
                    ? 'Reply skipped'
                    : 'Ready for your approval'}
            </span>
          </div>

          <p className="text-[12px] text-ink-secondary">
            To: <span className="font-medium text-ink">{replyDraft.to || 'Requester'}</span>
            {` · ${replyDraft.includesSlotsCount} option(s) included`}
          </p>

          <div className="space-y-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-semibold text-ink-muted">Subject</span>
              <input
                type="text"
                value={replySubjectValue}
                disabled={busy || !canApprove || replyDraft.status === 'sent'}
                onChange={(e) =>
                  setReplySubjectMap((prev) => ({
                    ...prev,
                    [draftKey]: e.target.value,
                  }))
                }
                className="w-full min-h-[40px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[12px] text-ink"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-semibold text-ink-muted">Reply message</span>
              <textarea
                rows={6}
                value={replyBodyValue}
                disabled={busy || !canApprove || replyDraft.status === 'sent'}
                onChange={(e) =>
                  setReplyBodyMap((prev) => ({
                    ...prev,
                    [draftKey]: e.target.value,
                  }))
                }
                className="w-full rounded-lg border border-border-strong bg-canvas p-2.5 text-[12px] text-ink leading-relaxed"
              />
            </label>
          </div>

          {canApprove && onSubmitCalendarDecisions && replyDraft.status !== 'sent' && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-[11px] text-ink-muted">
                {clarificationNeeded
                  ? 'Clarify the meeting date first before sending options.'
                  : 'Emails never send automatically without your approval.'}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => handleReplyAction('skip')}
                  className="min-h-[44px]"
                >
                  Skip reply
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  leftIcon={<Save className="h-3.5 w-3.5" />}
                  onClick={() => handleReplyAction('save_draft')}
                  className="min-h-[44px]"
                >
                  Save Draft
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={busy}
                  disabled={busy || clarificationNeeded}
                  leftIcon={<Send className="h-3.5 w-3.5" />}
                  onClick={() => handleReplyAction('approve_send')}
                  className="min-h-[44px]"
                >
                  Approve &amp; Send Reply
                </Button>
              </div>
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
              {(() => {
                const safeUrl = sanitizeExternalHttpsUrl(item.htmlLink);
                return safeUrl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline shrink-0"
                  >
                    <span>Open event</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                ) : null;
              })()}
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

      {/* Suggested Open Slots & Time Confirmation */}
      {suggestedSlots.length > 0 && (operations.length === 0 || Boolean(emailRequest)) && (
        <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
          <div className="px-3.5 py-2.5 bg-paper-muted/35 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 text-sage" aria-hidden="true" />
              <span className="text-[12px] font-semibold text-ink">
                Suggested Available Time Slots ({timeZone})
              </span>
            </div>
            {emailRequest && (
              <span className="text-[11px] text-ink-muted">
                Event is created only after confirming a time
              </span>
            )}
          </div>
          <div className="p-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
            {suggestedSlots.map((slot) => {
              const selectedSlot = chosenSchedulingSlotId === slot.slotId;
              const interactive = Boolean(canApprove && onSubmitCalendarDecisions && firstCreateOp && !clarificationNeeded);
              return interactive ? (
                <button
                  key={slot.slotId}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setConfirmSlotMap((prev) => ({
                      ...prev,
                      [planScope]: slot.slotId,
                    }));
                    if (firstCreateOp) {
                      const key = `${planScope}:${firstCreateOp.opId}`;
                      setSlotChoiceMap((prev) => ({ ...prev, [key]: slot.slotId }));
                      setSelectedMap((prev) => ({ ...prev, [key]: true }));
                    }
                  }}
                  className={cn(
                    'text-left rounded-lg border px-3 py-2.5 text-[12px] transition-colors cursor-pointer min-h-[44px]',
                    selectedSlot
                      ? 'border-accent bg-surface-sage/50 text-ink'
                      : 'border-border bg-canvas/60 text-ink hover:border-border-strong'
                  )}
                >
                  <p className="font-semibold text-ink">{slot.localLabel}</p>
                  <p className="text-[11px] text-ink-muted tabular-nums">
                    {slot.durationMinutes} min open · {slot.reason}
                  </p>
                </button>
              ) : (
                <div
                  key={slot.slotId}
                  className="rounded-lg border border-border bg-canvas/60 px-3 py-2 text-[12px]"
                >
                  <p className="font-semibold text-ink">{slot.localLabel}</p>
                  <p className="text-[11px] text-ink-muted">{slot.durationMinutes} min open</p>
                </div>
              );
            })}
          </div>
          {canApprove && onSubmitCalendarDecisions && firstCreateOp && !clarificationNeeded && (
            <div className="px-3.5 py-2.5 bg-paper-muted/25 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] text-ink-secondary">
                {chosenSchedulingSlotId
                  ? 'Confirm selected time to verify FreeBusy again and create the Calendar event.'
                  : 'Select one of the suggested open slots once agreed upon.'}
              </span>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || !chosenSchedulingSlotId}
                leftIcon={<CalendarCheck2 className="h-3.5 w-3.5" />}
                onClick={handleConfirmSlotAndCreate}
                className="min-h-[44px]"
              >
                Confirm Time &amp; Create Event
              </Button>
            </div>
          )}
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
              {(() => {
                const safeUrl = sanitizeExternalHttpsUrl(ev.htmlLink);
                return safeUrl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline shrink-0"
                  >
                    <span>Open</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                ) : null;
              })()}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
