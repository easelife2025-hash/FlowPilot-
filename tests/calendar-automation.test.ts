import assert from 'node:assert/strict';
import test from 'node:test';
import type { CalendarEventRecord } from '../lib/engine/calendar-types.ts';
import { formatCleanActivitySummary } from '../lib/engine/activity-summary.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import { recomputePermissionsForWorkflow, actionCreatesApprovalTask } from '../lib/automations/workflow-review.ts';
import {
  applyApprovedCalendarPlan,
  buildCalendarPreviewPlan,
  buildCalendarReminderConfig,
  checkAvailabilityForProposedWindow,
  detectCalendarConflicts,
  formatIsoOffsetInTimeZone,
  isIntervalWithinWorkingHours,
  queryCalendarFreeBusy,
  readCalendarEvents,
  resolveCalendarSchedulePreferences,
  suggestAvailableTimeSlots,
  zonedWallTimeToEpochMs,
  type CalendarApiFetcher,
} from '../lib/server/engine/calendar-automation.ts';
import type { WorkflowExecutionContext } from '../lib/server/engine/types.ts';

function makeContext(overrides: Partial<WorkflowExecutionContext> = {}): WorkflowExecutionContext {
  return {
    executionId: 'exec_cal_1',
    uid: 'user_cal_1',
    workflowId: 'wf_cal_1',
    workflowName: 'Executive Calendar Coordinator',
    spec: {} as WorkflowExecutionContext['spec'],
    approvedSensitiveCategories: new Set(),
    approvedTaskActionKeys: new Set(),
    accountEmails: {},
    triggerSource: 'manual_run',
    triggerMatchedCount: 0,
    gmailMessages: [],
    followupCandidates: [],
    sentMessages: [],
    driveFiles: [],
    driveSharedDrivesCount: 0,
    driveClassifications: [],
    driveUserDecisions: {},
    driveSuggestions: [],
    driveDuplicateGroups: [],
    driveOldFiles: [],
    drivePlannedOperations: [],
    driveReport: {} as WorkflowExecutionContext['driveReport'],
    calendarEvents: [],
    sheetsData: { rows: [] },
    extractedRecords: [],
    savedDriveFiles: [],
    skippedDuplicates: [],
    sheetsUpdatedRows: 0,
    classifications: [],
    detectedDuplicates: [],
    detectedConflicts: [],
    pendingApprovalTasksCreated: [],
    summaryNotes: [],
    ...overrides,
  };
}

function makeEvent(params: {
  id: string;
  summary: string;
  startIso: string;
  endIso: string;
  recurringEventId?: string;
  isRecurring?: boolean;
  attendees?: Array<{ email: string; self?: boolean; responseStatus?: string }>;
  transparency?: 'opaque' | 'transparent';
  isAllDay?: boolean;
}): CalendarEventRecord {
  const startMs = Date.parse(params.startIso);
  const endMs = Date.parse(params.endIso);
  return {
    id: params.id,
    calendarId: 'primary',
    summary: params.summary,
    startIso: params.startIso,
    endIso: params.endIso,
    startMs,
    endMs,
    isAllDay: Boolean(params.isAllDay),
    status: 'confirmed',
    transparency: params.transparency ?? 'opaque',
    recurringEventId: params.recurringEventId,
    isRecurring: Boolean(params.isRecurring || params.recurringEventId),
    attendees: params.attendees ?? [],
    attendeeCount: params.attendees?.length ?? 0,
  };
}

test('DST-safe IANA timezone conversion, working hours check, and calendar preference resolution', () => {
  // Winter PST (-08:00): 2026-01-15 09:30 America/Los_Angeles
  const pstMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 1, day: 15, hour: 9, minute: 30, second: 0 },
    'America/Los_Angeles'
  );
  assert.equal(
    formatIsoOffsetInTimeZone(pstMs, 'America/Los_Angeles'),
    '2026-01-15T09:30:00-08:00'
  );

  // Summer PDT (-07:00): 2026-06-15 09:30 America/Los_Angeles
  const pdtMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 6, day: 15, hour: 9, minute: 30, second: 0 },
    'America/Los_Angeles'
  );
  assert.equal(
    formatIsoOffsetInTimeZone(pdtMs, 'America/Los_Angeles'),
    '2026-06-15T09:30:00-07:00'
  );

  // Half-hour timezone (+05:30): Asia/Kolkata
  const istMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 14, minute: 15, second: 0 },
    'Asia/Kolkata'
  );
  assert.equal(
    formatIsoOffsetInTimeZone(istMs, 'Asia/Kolkata'),
    '2026-12-14T14:15:00+05:30'
  );

  const prefs = resolveCalendarSchedulePreferences({
    stepConfig: {
      workingHoursStart: '09:00',
      workingHoursEnd: '17:00',
      workingDays: 'Mon, Tue, Wed, Thu, Fri',
      durationMinutes: 45,
      bufferMinutes: 15,
      reminderMinutes: 10,
      reminderMethod: 'both',
      sendUpdates: 'externalOnly',
      recurringScope: 'series',
    },
    resolvedCalendar: {
      id: 'work@company.com',
      summary: 'Work Calendar',
      primary: false,
      timeZone: 'America/New_York',
      accountEmail: 'alex@company.com',
    },
  });

  assert.equal(prefs.calendarId, 'work@company.com');
  assert.equal(prefs.calendarName, 'Work Calendar');
  assert.equal(prefs.timeZone, 'America/New_York');
  assert.equal(prefs.durationMinutes, 45);
  assert.equal(prefs.bufferMinutes, 15);
  assert.equal(prefs.sendUpdates, 'externalOnly');
  assert.equal(prefs.recurringScope, 'series');

  const remCfg = buildCalendarReminderConfig(prefs);
  assert.equal(remCfg.useDefault, false);
  assert.deepEqual(remCfg.overrides, [
    { method: 'popup', minutes: 10 },
    { method: 'email', minutes: 10 },
  ]);

  // 2026-12-14 is Monday; 10:00–10:45 America/New_York is inside Mon-Fri 09:00-17:00
  const monStart = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 10, minute: 0 },
    'America/New_York'
  );
  assert.equal(
    isIntervalWithinWorkingHours(monStart, monStart + 45 * 60_000, prefs).ok,
    true
  );

  // 2026-12-12 is Saturday -> rejected on Mon-Fri
  const satStart = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 12, hour: 10, minute: 0 },
    'America/New_York'
  );
  assert.equal(
    isIntervalWithinWorkingHours(satStart, satStart + 45 * 60_000, prefs).ok,
    false
  );
});

test('readCalendarEvents paginates singleEvents=true in local timezone and skips cancelled events', async () => {
  const seenUrls: string[] = [];
  const apiFetch: CalendarApiFetcher = async (req) => {
    seenUrls.push(req.url);
    const url = new URL(req.url);
    const page = url.searchParams.get('pageToken');
    if (!page) {
      return new Response(
        JSON.stringify({
          nextPageToken: 'page_2',
          items: [
            {
              id: 'ev_1',
              summary: 'Weekly Standup',
              recurringEventId: 'series_standup',
              start: { dateTime: '2026-12-14T09:00:00-05:00' },
              end: { dateTime: '2026-12-14T09:30:00-05:00' },
              status: 'confirmed',
            },
            {
              id: 'ev_cancelled',
              summary: 'Cancelled Sync',
              start: { dateTime: '2026-12-14T10:00:00-05:00' },
              end: { dateTime: '2026-12-14T10:30:00-05:00' },
              status: 'cancelled',
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        items: [
          {
            id: 'ev_2',
            summary: 'Client Review',
            start: { dateTime: '2026-12-14T11:00:00-05:00' },
            end: { dateTime: '2026-12-14T11:45:00-05:00' },
            status: 'confirmed',
            attendees: [{ email: 'client@acme.com' }],
          },
        ],
      }),
      { status: 200 }
    );
  };

  const events = await readCalendarEvents(apiFetch, {
    calendarId: 'primary',
    timeMinIso: '2026-12-14T00:00:00-05:00',
    timeMaxIso: '2026-12-15T23:59:59-05:00',
    timeZone: 'America/New_York',
  });

  assert.equal(seenUrls.length, 2);
  assert.ok(seenUrls[0].includes('singleEvents=true'));
  assert.ok(seenUrls[0].includes('timeZone=America%2FNew_York'));
  assert.equal(events.length, 2);
  assert.equal(events[0].id, 'ev_1');
  assert.equal(events[0].isRecurring, true);
  assert.equal(events[0].recurringEventId, 'series_standup');
  assert.equal(events[1].id, 'ev_2');
  assert.equal(events[1].attendeeCount, 1);
});

test('detectCalendarConflicts detects overlaps + insufficient buffers while ignoring transparent/declined events', () => {
  const events: CalendarEventRecord[] = [
    makeEvent({
      id: 'e1',
      summary: 'Design Sync',
      startIso: '2026-12-14T09:00:00-05:00',
      endIso: '2026-12-14T10:00:00-05:00',
      recurringEventId: 'rec_design',
    }),
    makeEvent({
      id: 'e2',
      summary: 'Sprint Triage',
      startIso: '2026-12-14T09:45:00-05:00',
      endIso: '2026-12-14T10:30:00-05:00',
    }),
    makeEvent({
      id: 'e3',
      summary: '1:1 Check-in',
      startIso: '2026-12-14T10:35:00-05:00',
      endIso: '2026-12-14T11:00:00-05:00',
    }),
    makeEvent({
      id: 'e_free',
      summary: 'Focus Block (Free)',
      startIso: '2026-12-14T09:00:00-05:00',
      endIso: '2026-12-14T11:00:00-05:00',
      transparency: 'transparent',
    }),
    makeEvent({
      id: 'e_declined',
      summary: 'Optional Town Hall',
      startIso: '2026-12-14T09:00:00-05:00',
      endIso: '2026-12-14T11:00:00-05:00',
      attendees: [{ email: 'me@co.com', self: true, responseStatus: 'declined' }],
    }),
  ];

  const conflicts = detectCalendarConflicts(events, 15, 'America/New_York');
  assert.equal(conflicts.length, 2);

  assert.equal(conflicts[0].kind, 'overlap');
  assert.equal(conflicts[0].overlapMinutes, 15);
  assert.equal(conflicts[0].isRecurringInvolved, true);

  assert.equal(conflicts[1].kind, 'insufficient_buffer');
  assert.equal(conflicts[1].gapMinutes, 5);
  assert.equal(conflicts[1].bufferMinutesRequired, 15);
});

test('FreeBusy query & suggestAvailableTimeSlots respect working hours, duration, and meeting buffers', async () => {
  const apiFetch: CalendarApiFetcher = async (req) => {
    assert.equal(req.method, 'POST');
    assert.ok(req.url.endsWith('/freeBusy'));
    return new Response(
      JSON.stringify({
        calendars: {
          primary: {
            busy: [
              // 09:00 - 10:00 busy on 2026-12-14 (Monday)
              {
                start: '2026-12-14T09:00:00-05:00',
                end: '2026-12-14T10:00:00-05:00',
              },
              // 10:30 - 11:00 busy -> 30m gap (10:00-10:30) is NOT enough when buffer=15m!
              {
                start: '2026-12-14T10:30:00-05:00',
                end: '2026-12-14T11:00:00-05:00',
              },
            ],
          },
        },
      }),
      { status: 200 }
    );
  };

  const windowStartIso = '2026-12-14T08:00:00-05:00';
  const windowEndIso = '2026-12-14T17:00:00-05:00';
  const busyBlocks = await queryCalendarFreeBusy(apiFetch, {
    calendarIds: ['primary'],
    timeMinIso: windowStartIso,
    timeMaxIso: windowEndIso,
    timeZone: 'America/New_York',
  });
  assert.equal(busyBlocks.length, 2);

  const prefs = resolveCalendarSchedulePreferences({
    stepConfig: {
      timeZone: 'America/New_York',
      workingHoursStart: '09:00',
      workingHoursEnd: '17:00',
      workingDays: 'Mon, Tue, Wed, Thu, Fri',
      durationMinutes: 30,
      bufferMinutes: 15,
    },
  });

  const slots = suggestAvailableTimeSlots({
    events: [],
    busyBlocks,
    prefs,
    windowStartMs: Date.parse(windowStartIso),
    windowEndMs: Date.parse(windowEndIso),
    durationMinutes: 30,
    maxSlots: 3,
  });

  assert.ok(slots.length >= 1);
  // First valid start after 11:00 with 15m buffer is 11:15 America/New_York
  assert.equal(slots[0].startIso, '2026-12-14T11:15:00-05:00');
  assert.equal(slots[0].endIso, '2026-12-14T11:45:00-05:00');
});

test('buildCalendarPreviewPlan checks availability before proposing & applyApprovedCalendarPlan handles slot switching, recurring scope, sendUpdates, and conflict refusal', async () => {
  const nowMs = Date.parse('2026-12-14T08:00:00-05:00');
  const existingEvents: CalendarEventRecord[] = [
    makeEvent({
      id: 'ev_busy',
      summary: 'Architecture Sync',
      startIso: '2026-12-14T10:00:00-05:00',
      endIso: '2026-12-14T11:00:00-05:00',
      recurringEventId: 'rec_arch_series',
      attendees: [{ email: 'partner@external.com' }],
    }),
  ];

  const prefs = resolveCalendarSchedulePreferences({
    stepConfig: {
      calendarId: 'primary',
      calendarName: 'Primary calendar',
      timeZone: 'America/New_York',
      workingHoursStart: '09:00',
      workingHoursEnd: '17:00',
      workingDays: 'Mon, Tue, Wed, Thu, Fri',
      durationMinutes: 30,
      bufferMinutes: 15,
      reminderMinutes: 20,
      reminderMethod: 'email',
      sendUpdates: 'externalOnly',
    },
  });

  // Direct checkAvailabilityForProposedWindow check
  const availCheck = checkAvailabilityForProposedWindow({
    startMs: Date.parse('2026-12-14T10:15:00-05:00'),
    endMs: Date.parse('2026-12-14T10:45:00-05:00'),
    prefs,
    events: existingEvents,
    busyBlocks: [],
    windowStartMs: nowMs,
    windowEndMs: nowMs + 24 * 60 * 60_000,
  });
  assert.equal(availCheck.isProposedSlotAvailable, false);
  assert.ok(availCheck.alternativeSlots.length > 0);

  // 1) Propose a conflicting slot (10:15 conflicts with 10:00–11:00)
  const previewWithConflict = await buildCalendarPreviewPlan({
    ctx: makeContext(),
    stepConfig: {
      eventTitle: 'Quarterly Planning',
      proposedStartIso: '2026-12-14T10:15:00-05:00',
      attendees: ['team@acme.com'],
    },
    operationKind: 'create_event',
    prefs,
    events: existingEvents,
    busyBlocks: [],
    nowMs,
  });

  assert.equal(previewWithConflict.operations.length, 1);
  const createOp = previewWithConflict.operations[0];
  assert.equal(createOp.availabilityChecked, true);
  assert.equal(createOp.availabilityStatus, 'conflict_detected');
  assert.equal(createOp.selected, false);
  assert.ok(createOp.alternativeSlots.length > 0);

  // 2) Attempting to force-apply WITHOUT picking an open slot must be refused (zero API writes!)
  const writeCalls: Array<{ method: string; url: string; body?: unknown }> = [];
  const trackingApi: CalendarApiFetcher = async (req) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      writeCalls.push({ method, url: req.url, body: req.body });
    }
    if (method === 'GET' && req.url.includes('privateExtendedProperty')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    if (method === 'GET') {
      return new Response(JSON.stringify({ id: 'ev_busy', status: 'confirmed' }), {
        status: 200,
      });
    }
    return new Response(
      JSON.stringify({ id: 'created_1', summary: 'Quarterly Planning', htmlLink: 'https://cal/ev' }),
      { status: 200 }
    );
  };

  const refusedReport = await applyApprovedCalendarPlan({
    uid: 'user_cal_1',
    workflowId: 'wf_cal_1',
    workflowName: 'Test',
    executionId: 'exec_refused',
    preview: previewWithConflict,
    userDecisions: {
      [createOp.opId]: { action: 'apply' },
    },
    apiFetch: trackingApi,
  });
  assert.equal(writeCalls.length, 0);
  assert.equal(refusedReport.failedCount, 1);
  assert.match(refusedReport.appliedChanges[0].error ?? '', /Refused to schedule/i);

  // 3) Selecting a suggested open slot creates the event cleanly with reminders & sendUpdates
  const pickedSlot = createOp.alternativeSlots[0];
  const createdReport = await applyApprovedCalendarPlan({
    uid: 'user_cal_1',
    workflowId: 'wf_cal_1',
    workflowName: 'Test',
    executionId: 'exec_created',
    preview: previewWithConflict,
    userDecisions: {
      [createOp.opId]: {
        action: 'apply',
        chosenSlotId: pickedSlot.slotId,
        sendUpdates: 'all',
      },
    },
    apiFetch: trackingApi,
  });
  assert.equal(writeCalls.length, 1);
  assert.equal(writeCalls[0].method, 'POST');
  assert.ok(writeCalls[0].url.includes('sendUpdates=all'));
  const postedBody = writeCalls[0].body as {
    start?: { dateTime?: string; timeZone?: string };
    reminders?: { useDefault: boolean; overrides: Array<{ method: string; minutes: number }> };
  };
  assert.equal(postedBody.start?.dateTime, pickedSlot.startIso);
  assert.equal(postedBody.start?.timeZone, 'America/New_York');
  assert.deepEqual(postedBody.reminders, {
    useDefault: false,
    overrides: [{ method: 'email', minutes: 20 }],
  });
  assert.equal(createdReport.createdCount, 1);
  assert.equal(createdReport.attendeesNotifiedCount, 1);

  // 4) Rescheduling a recurring event with recurringScope='series' targets recurringEventId
  const updatePreview = await buildCalendarPreviewPlan({
    ctx: makeContext(),
    stepConfig: {
      targetEventQuery: 'Architecture Sync',
      proposedStartIso: '2026-12-14T13:00:00-05:00',
      recurringScope: 'series',
      sendUpdates: 'externalOnly',
    },
    operationKind: 'update_event',
    prefs,
    events: existingEvents,
    busyBlocks: [],
    nowMs,
  });
  assert.equal(updatePreview.operations[0].isRecurring, true);
  assert.equal(updatePreview.operations[0].recurringEventId, 'rec_arch_series');
  assert.equal(updatePreview.operations[0].availabilityStatus, 'available');

  writeCalls.length = 0;
  const updatedReport = await applyApprovedCalendarPlan({
    uid: 'user_cal_1',
    workflowId: 'wf_cal_1',
    workflowName: 'Test',
    executionId: 'exec_updated',
    preview: updatePreview,
    userDecisions: {
      [updatePreview.operations[0].opId]: {
        action: 'apply',
        recurringScope: 'series',
        sendUpdates: 'externalOnly',
      },
    },
    apiFetch: trackingApi,
  });
  assert.equal(writeCalls.length, 1);
  assert.equal(writeCalls[0].method, 'PATCH');
  assert.ok(writeCalls[0].url.includes('/events/rec_arch_series?'));
  assert.ok(writeCalls[0].url.includes('sendUpdates=externalOnly'));
  assert.equal(updatedReport.updatedCount, 1);

  // 5) Cancelling an event uses DELETE and passes sendUpdates
  const cancelPreview = await buildCalendarPreviewPlan({
    ctx: makeContext(),
    stepConfig: {
      targetEventQuery: 'Architecture Sync',
      recurringScope: 'single_instance',
      sendUpdates: 'all',
    },
    operationKind: 'cancel_event',
    prefs,
    events: existingEvents,
    busyBlocks: [],
    nowMs,
  });
  writeCalls.length = 0;
  const cancelledReport = await applyApprovedCalendarPlan({
    uid: 'user_cal_1',
    workflowId: 'wf_cal_1',
    workflowName: 'Test',
    executionId: 'exec_cancelled',
    preview: cancelPreview,
    userDecisions: {
      [cancelPreview.operations[0].opId]: {
        action: 'apply',
        recurringScope: 'single_instance',
        sendUpdates: 'all',
      },
    },
    apiFetch: trackingApi,
  });
  assert.equal(writeCalls.length, 1);
  assert.equal(writeCalls[0].method, 'DELETE');
  assert.ok(writeCalls[0].url.includes('/events/ev_busy?'));
  assert.ok(writeCalls[0].url.includes('sendUpdates=all'));
  assert.equal(cancelledReport.cancelledCount, 1);
});

test('Calendar planner, validator (<=12 config keys), approval gates, and Activity summary stay clean', () => {
  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'Smart Meeting Scheduler',
      instructionSummary:
        'Check my Google Calendar availability, detect scheduling conflicts, suggest available 30 minute time slots in America/New_York with 15 min buffer, and schedule the meeting with reminders.',
      requiredGoogleIntegrations: ['calendar'],
      triggerType: 'calendar_event_upcoming',
      triggerConfigEntries: [
        { key: 'timeZone', value: 'America/New_York' },
        { key: 'workingHoursStart', value: '09:00' },
        { key: 'workingHoursEnd', value: '17:00' },
        { key: 'bufferMinutes', value: 15 },
        { key: 'durationMinutes', value: 30 },
      ],
      conditions: ['Only within configured working hours'],
      destinationResources: [
        {
          serviceId: 'calendar',
          resourceType: 'Google Calendar',
          targetName: 'Primary calendar',
          detail: 'Checks FreeBusy and creates approved events.',
        },
      ],
      orderedActions: [
        {
          actionType: 'calendar_check_availability',
          description: 'Check FreeBusy and working hours.',
          configEntries: [
            { key: 'timeZone', value: 'America/New_York' },
            { key: 'durationMinutes', value: 30 },
            { key: 'bufferMinutes', value: 15 },
          ],
        },
        {
          actionType: 'calendar_create_event_proposal',
          description: 'Propose event and wait for approval.',
          configEntries: [
            { key: 'timeZone', value: 'America/New_York' },
            { key: 'durationMinutes', value: 30 },
            { key: 'sendUpdates', value: 'all' },
          ],
        },
      ],
      inputData: ['Google Calendar events'],
      scheduleMode: 'event_driven',
      scheduleIntervalLabel: 'When triggered',
      riskLevel: 'medium',
    },
    'Check my Google Calendar availability, detect conflicts, and schedule a 30 minute meeting with approval'
  );

  const built = validateAndBuildWorkflowSpec(repaired);
  assert.ok(Object.keys(built.triggerConfig).length <= 12);
  for (const step of built.orderedActions) {
    assert.ok(Object.keys(step.config).length <= 12);
  }
  const writeStep = built.orderedActions.find(
    (a) => a.actionType === 'calendar_create_event_proposal'
  );
  assert.ok(writeStep);
  assert.equal(
    actionCreatesApprovalTask(writeStep, built.instructionSummary),
    true
  );
  const perms = recomputePermissionsForWorkflow(
    built.requiredGoogleIntegrations,
    built.orderedActions,
    built.triggerType
  );
  assert.ok(
    perms.some(
      (p) =>
        p.serviceId === 'calendar' &&
        p.scopes.some((s) => s.includes('calendar.events') && !s.endsWith('.readonly'))
    )
  );

  const summary = formatCleanActivitySummary({
    status: 'succeeded',
    summary: '',
    workflowName: 'Morning Calendar Sync',
    services: ['calendar'],
    tasksProcessed: 2,
    stepsTotal: 1,
    stepsSucceeded: 1,
    calendarReport: {
      calendarId: 'primary',
      calendarName: 'Work',
      timeZone: 'America/New_York',
      operationKind: 'create_event',
      eventsReadCount: 6,
      upcomingMeetingsCount: 6,
      conflictCount: 1,
      suggestedSlotCount: 4,
      createdCount: 2,
      updatedCount: 0,
      cancelledCount: 0,
      reminderUpdatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      attendeesNotifiedCount: 3,
      availabilityChecked: true,
      summary: '2 calendar events created successfully.',
      appliedChanges: [],
      upcomingEvents: [],
      conflicts: [],
      suggestedSlots: [],
      generatedAtMs: Date.now(),
    },
  });
  assert.match(summary, /2 calendar events created/i);
});
