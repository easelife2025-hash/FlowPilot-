import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  CalendarBusyBlock,
  CalendarEventRecord,
} from '../lib/engine/calendar-types.ts';
import { formatCleanActivitySummary } from '../lib/engine/activity-summary.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import { buildStructuredSpecFromTemplate } from '../lib/automations/workflow-review.ts';
import { AUTOMATION_TEMPLATE_BY_ID } from '../lib/automations/templates.ts';
import {
  analyzeEmailMeetingRequest,
  applyApprovedCalendarPlan,
  buildCalendarPreviewPlan,
  findSuitableSlotsForEmailRequest,
  generateSchedulingReplyDraftWithAI,
  parseEmailSchedulingHeuristic,
  parseRequestedDurationMinutes,
  pickBestMeetingRequestEmail,
  resolveCalendarSchedulePreferences,
  zonedWallTimeToEpochMs,
  type CalendarApiFetcher,
} from '../lib/server/engine/calendar-automation.ts';
import type {
  FetchedGmailItem,
  WorkflowExecutionContext,
} from '../lib/server/engine/types.ts';

function makeContext(
  overrides: Partial<WorkflowExecutionContext> = {}
): WorkflowExecutionContext {
  return {
    executionId: 'exec_sched_1',
    uid: 'user_sched_1',
    workflowId: 'wf_sched_1',
    workflowName: 'AI Gmail Meeting Scheduler',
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

function makeEmail(overrides: Partial<FetchedGmailItem> = {}): FetchedGmailItem {
  return {
    id: 'msg_meet_1',
    threadId: 'thread_meet_1',
    subject: 'Q4 Design Review Meeting',
    from: 'Alex Rivera <alex@client.com>',
    to: 'me@company.com',
    snippet: 'Could we schedule a 45 minute meeting tomorrow?',
    bodyText:
      'Hi there, could we schedule a 45 minute meeting tomorrow to review the Q4 design specs?',
    dateHeader: 'Mon, 14 Dec 2026 09:00:00 -0500',
    internalDateMs: Date.parse('2026-12-14T14:00:00Z'),
    labelIds: ['INBOX'],
    isImportant: false,
    isUnread: true,
    attachments: [],
    ...overrides,
  };
}

function makePrefs(timeZone = 'America/New_York') {
  return resolveCalendarSchedulePreferences({
    stepConfig: {
      workingHoursStart: '09:00',
      workingHoursEnd: '17:00',
      workingDays: 'Mon, Tue, Wed, Thu, Fri',
      durationMinutes: 30,
      bufferMinutes: 15,
      reminderMinutes: 15,
      lookaheadHours: 120,
    },
    resolvedCalendar: {
      id: 'primary',
      summary: 'Work Calendar',
      primary: true,
      timeZone,
      accountEmail: 'me@company.com',
    },
  });
}

test('pickBestMeetingRequestEmail prioritizes real scheduling requests over newsletters', () => {
  const newsletter = makeEmail({
    id: 'msg_news',
    from: 'Newsletter <noreply@digest.example.com>',
    subject: 'Weekly product digest',
    bodyText: 'Check out our calendar tips and weekly schedule highlights.',
    internalDateMs: Date.parse('2026-12-14T16:00:00Z'),
  });
  const request = makeEmail({
    id: 'msg_real',
    from: 'Jordan <jordan@acme.com>',
    subject: 'Product demo call?',
    bodyText: 'Are you available for a 30 min meeting tomorrow afternoon?',
    internalDateMs: Date.parse('2026-12-14T14:00:00Z'),
  });

  const best = pickBestMeetingRequestEmail([newsletter, request]);
  assert.equal(best?.id, 'msg_real');
});

test('parseEmailSchedulingHeuristic extracts duration, date range, and defaults duration cleanly', async () => {
  const nowMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 8, minute: 0 },
    'America/New_York'
  ); // Monday 08:00 NY
  const prefs = makePrefs('America/New_York');

  const d1 = parseRequestedDurationMinutes('Let us grab a half hour call', 30);
  assert.equal(d1.durationMinutes, 30);
  assert.equal(d1.durationSource, 'extracted');

  const dFallback = parseRequestedDurationMinutes(
    'Let us catch up tomorrow to discuss onboarding',
    45
  );
  assert.equal(dFallback.durationMinutes, 45);
  assert.equal(dFallback.durationSource, 'default_preference');

  const parsedRange = await analyzeEmailMeetingRequest({
    email: makeEmail({
      subject: 'Roadmap sync',
      bodyText:
        'Can we schedule a 45 minute meeting between Dec 16 and Dec 18, 2026? EST works best.',
    }),
    prefs,
    nowMs,
    useAi: false,
  });

  assert.equal(parsedRange.isDateAmbiguous, false);
  assert.equal(parsedRange.requestedDurationMinutes, 45);
  assert.equal(parsedRange.durationSource, 'extracted');
  assert.equal(parsedRange.senderTimeZoneMention, 'EST');
  assert.ok(parsedRange.rangeStartIso?.startsWith('2026-12-16'));
  assert.ok(parsedRange.rangeEndIso?.startsWith('2026-12-18'));

  // Open availability question should NOT be flagged as ambiguous
  const openAvail = parseEmailSchedulingHeuristic({
    email: makeEmail({
      bodyText: 'When are you free for a quick 30 min chat? Suggest three available times.',
    }),
    prefs,
    nowMs,
  });
  assert.equal(openAvail.isDateAmbiguous, false);
  assert.equal(openAvail.requestedDurationMinutes, 30);
});

test('parseEmailSchedulingHeuristic flags ambiguous numeric dates, bare clock times, vague distant dates, and past dates', () => {
  const nowMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 8, minute: 0 },
    'America/New_York'
  );
  const prefs = makePrefs('America/New_York');

  const slashDate = parseEmailSchedulingHeuristic({
    email: makeEmail({ bodyText: 'Can we meet on 05/06 for 30 minutes?' }),
    prefs,
    nowMs,
  });
  assert.equal(slashDate.isDateAmbiguous, true);
  assert.ok(slashDate.clarificationQuestion);

  const bareTime = parseEmailSchedulingHeuristic({
    email: makeEmail({ bodyText: 'Let us meet at 2:00 pm for 30 minutes.' }),
    prefs,
    nowMs,
  });
  assert.equal(bareTime.isDateAmbiguous, true);

  const vagueMonth = parseEmailSchedulingHeuristic({
    email: makeEmail({ bodyText: 'Let us meet sometime next month.' }),
    prefs,
    nowMs,
  });
  assert.equal(vagueMonth.isDateAmbiguous, true);

  const pastDate = parseEmailSchedulingHeuristic({
    email: makeEmail({ bodyText: 'Can we meet on Dec 10, 2026?' }),
    prefs,
    nowMs,
  });
  assert.equal(pastDate.isDateAmbiguous, true);
});

test('findSuitableSlotsForEmailRequest finds 3 open slots respecting working hours, buffer time, and FreeBusy blocks', () => {
  const tz = 'America/Los_Angeles';
  const prefs = makePrefs(tz);
  // Monday Dec 14 2026 08:00 PT
  const nowMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 8, minute: 0 },
    tz
  );

  // Busy from 09:00-11:30 on Tue Dec 15 via Calendar event & 13:00-15:00 via FreeBusy
  const events: CalendarEventRecord[] = [
    {
      id: 'ev_busy_1',
      calendarId: 'primary',
      summary: 'Morning Standup Block',
      startIso: '2026-12-15T09:00:00-08:00',
      endIso: '2026-12-15T11:30:00-08:00',
      startMs: Date.parse('2026-12-15T09:00:00-08:00'),
      endMs: Date.parse('2026-12-15T11:30:00-08:00'),
      isAllDay: false,
      status: 'confirmed',
      transparency: 'opaque',
      isRecurring: false,
      attendees: [],
      attendeeCount: 0,
    },
  ];
  const busyBlocks: CalendarBusyBlock[] = [
    {
      calendarId: 'primary',
      startIso: '2026-12-15T13:00:00-08:00',
      endIso: '2026-12-15T15:00:00-08:00',
      startMs: Date.parse('2026-12-15T13:00:00-08:00'),
      endMs: Date.parse('2026-12-15T15:00:00-08:00'),
    },
  ];

  const req = parseEmailSchedulingHeuristic({
    email: makeEmail({
      bodyText: 'Could we meet for 45 minutes between Dec 15, 2026 and Dec 17, 2026?',
    }),
    prefs,
    nowMs,
  });

  const found = findSuitableSlotsForEmailRequest({
    emailRequest: req,
    prefs,
    events,
    busyBlocks,
    nowMs,
    maxSlots: 3,
  });

  assert.equal(found.slots.length, 3);
  for (const slot of found.slots) {
    assert.equal(slot.durationMinutes, 45);
    // Must not overlap Morning Standup Block +/- 15m buffer or FreeBusy block +/- 15m buffer
    const buf = 15 * 60_000;
    const evA = events[0];
    assert.ok(slot.endMs + buf <= evA.startMs || slot.startMs >= evA.endMs + buf);
    const fb = busyBlocks[0];
    assert.ok(slot.endMs + buf <= fb.startMs || slot.startMs >= fb.endMs + buf);
  }
});

test('generateSchedulingReplyDraftWithAI builds deterministic draft listing all 3 slots or clarification prompt', async () => {
  const tz = 'America/New_York';
  const prefs = makePrefs(tz);
  const nowMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 8, minute: 0 },
    tz
  );
  const email = makeEmail({
    bodyText: 'When are you free this week for a 30 minute sync?',
  });
  const req = parseEmailSchedulingHeuristic({ email, prefs, nowMs });
  const found = findSuitableSlotsForEmailRequest({
    emailRequest: req,
    prefs,
    events: [],
    busyBlocks: [],
    nowMs,
    maxSlots: 3,
  });

  const draft = await generateSchedulingReplyDraftWithAI({
    workflowName: 'AI Gmail Meeting Scheduler',
    email,
    emailRequest: req,
    suggestedSlots: found.slots,
    prefs,
    useAi: false,
  });

  assert.equal(draft.to, 'alex@client.com');
  assert.equal(draft.subject, 'Re: Q4 Design Review Meeting');
  for (const slot of found.slots) {
    assert.ok(draft.bodyText.includes(slot.localLabel));
  }

  const clarifyDraft = await generateSchedulingReplyDraftWithAI({
    workflowName: 'AI Gmail Meeting Scheduler',
    email,
    emailRequest: { ...req, isDateAmbiguous: true },
    suggestedSlots: [],
    prefs,
    clarificationNeeded: true,
    clarificationQuestion: 'Did you mean May 6 or June 5?',
    useAi: false,
  });
  assert.ok(clarifyDraft.bodyText.includes('May 6 or June 5'));
});

test('two-stage confirmation blocks unconfirmed Gmail scheduling events and re-checks FreeBusy before creation', async () => {
  const tz = 'America/New_York';
  const prefs = makePrefs(tz);
  const nowMs = zonedWallTimeToEpochMs(
    { year: 2026, month: 12, day: 14, hour: 8, minute: 0 },
    tz
  );
  const email = makeEmail({
    bodyText: 'Can we meet on Dec 15, 2026 for 30 minutes?',
  });
  const req = parseEmailSchedulingHeuristic({ email, prefs, nowMs });
  const found = findSuitableSlotsForEmailRequest({
    emailRequest: req,
    prefs,
    events: [],
    busyBlocks: [],
    nowMs,
    maxSlots: 3,
  });

  const ctx = makeContext({
    gmailMessages: [email],
  });

  const preview = await buildCalendarPreviewPlan({
    ctx,
    stepConfig: { durationMinutes: 30 },
    operationKind: 'create_event',
    prefs,
    events: [],
    busyBlocks: [],
    nowMs,
    maxSuggestedSlots: 3,
    priorPreview: {
      planId: 'plan_1',
      planHash: 'hash_1',
      operationKind: 'suggest_slots',
      calendarId: prefs.calendarId,
      calendarName: prefs.calendarName,
      timeZone: prefs.timeZone,
      preferences: prefs,
      upcomingEvents: [],
      conflicts: [],
      suggestedSlots: found.slots,
      operations: [],
      readyOperationCount: 0,
      blockedOperationCount: 0,
      warnings: [],
      summary: 'Found 3 slots',
      emailSchedulingRequest: req,
      clarificationNeeded: false,
      eventConfirmed: false,
      createdAtMs: nowMs,
    },
  });

  assert.equal(preview.operations.length, 1);
  assert.equal(preview.operations[0].requiresTimeConfirmation, true);
  assert.equal(preview.operations[0].selected, false);

  let postCalls = 0;
  const mockFetch: CalendarApiFetcher = async (init) => {
    if (init.method === 'POST') postCalls += 1;
    return new Response(JSON.stringify({ id: 'created_1', status: 'confirmed' }), {
      status: 200,
    });
  };

  // Attempt apply WITHOUT confirming time -> must skip and NOT call Calendar POST!
  const unconfirmedApplied = await applyApprovedCalendarPlan({
    uid: ctx.uid,
    workflowId: ctx.workflowId,
    workflowName: ctx.workflowName,
    executionId: ctx.executionId,
    apiFetch: mockFetch,
    preview,
    userDecisions: {
      [preview.operations[0].opId]: {
        action: 'apply',
      },
    },
  });
  assert.equal(postCalls, 0);
  assert.equal(unconfirmedApplied.appliedChanges[0].status, 'failed');
  assert.ok(
    unconfirmedApplied.appliedChanges[0].error?.includes(
      'not been explicitly confirmed'
    )
  );

  // Now confirm slot #0, EXCEPT live FreeBusy shows someone just booked over that slot!
  const chosenSlot = preview.suggestedSlots[0];
  const staleConflictApplied = await applyApprovedCalendarPlan({
    uid: ctx.uid,
    workflowId: ctx.workflowId,
    workflowName: ctx.workflowName,
    executionId: ctx.executionId,
    apiFetch: mockFetch,
    preview: {
      ...preview,
      eventConfirmed: true,
    },
    userDecisions: {
      [preview.operations[0].opId]: {
        action: 'apply',
        chosenSlotId: chosenSlot.slotId,
        confirmed: true,
      },
    },
    liveBusyBlocks: [
      {
        calendarId: 'primary',
        startIso: chosenSlot.startIso,
        endIso: chosenSlot.endIso,
        startMs: chosenSlot.startMs,
        endMs: chosenSlot.endMs,
      },
    ],
  });
  assert.equal(postCalls, 0);
  assert.equal(staleConflictApplied.appliedChanges[0].status, 'failed');
  assert.ok(staleConflictApplied.appliedChanges[0].error?.includes('conflict or is outside working hours'));

  // Now confirm slot #0 with clear live FreeBusy -> creates event cleanly
  const cleanApplied = await applyApprovedCalendarPlan({
    uid: ctx.uid,
    workflowId: ctx.workflowId,
    workflowName: ctx.workflowName,
    executionId: ctx.executionId,
    apiFetch: mockFetch,
    preview: {
      ...preview,
      eventConfirmed: true,
    },
    userDecisions: {
      [preview.operations[0].opId]: {
        action: 'apply',
        chosenSlotId: chosenSlot.slotId,
        confirmed: true,
      },
    },
    liveBusyBlocks: [],
  });
  assert.equal(postCalls, 1);
  assert.equal(cleanApplied.appliedChanges[0].status, 'applied');
});

test('planner, template schema, and Activity summary handle the Gmail-to-Calendar 3-slot workflow', () => {
  const prompt =
    'When someone requests a meeting through Gmail, check my calendar and suggest three available times during my working hours.';
  const repaired = repairCandidateFromPrompt(
    {
      // Deliberately out-of-order rawActions from an LLM to confirm canonical repair
      orderedActions: [
        { actionType: 'gmail_send_email', description: 'Send options' },
        { actionType: 'calendar_suggest_slots', description: 'Find slots' },
      ],
    },
    prompt
  );
  const spec = validateAndBuildWorkflowSpec(repaired);
  assert.equal(spec.triggerType, 'gmail_message_received');
  assert.deepEqual(
    spec.orderedActions.map((a) => a.actionType),
    [
      'gmail_search_messages',
      'calendar_suggest_slots',
      'gmail_create_draft',
      'calendar_create_event_proposal',
    ]
  );
  assert.equal(spec.orderedActions[1].config.maxSlots, 3);
  assert.ok(typeof spec.orderedActions[0].config.keywords === 'string');

  const tpl = AUTOMATION_TEMPLATE_BY_ID['calendar-ai-gmail-scheduling'];
  assert.ok(tpl);
  const tplSpec = buildStructuredSpecFromTemplate(tpl, {
    targetCalendar: 'Primary calendar',
    defaultDuration: '30 minutes',
    workingHours: '09:00-17:00 with 15 min buffer',
    defaultSlots: '3',
  });
  assert.deepEqual(
    tplSpec.orderedActions.map((a) => a.actionType),
    [
      'gmail_search_messages',
      'calendar_suggest_slots',
      'gmail_create_draft',
      'calendar_create_event_proposal',
    ]
  );

  const summary = formatCleanActivitySummary({
    status: 'awaiting_approval',
    workflowName: 'AI Gmail Scheduler',
    summary: 'Waiting for reply approval',
    services: ['gmail', 'calendar'],
    tasksProcessed: 1,
    stepsTotal: 4,
    stepsSucceeded: 3,
    calendarPreview: {
      planId: 'p1',
      planHash: 'h1',
      operationKind: 'suggest_slots',
      calendarId: 'primary',
      calendarName: 'Work',
      timeZone: 'America/New_York',
      preferences: makePrefs('America/New_York'),
      upcomingEvents: [],
      conflicts: [],
      emailSchedulingRequest: {
        messageId: 'm1',
        threadId: 't1',
        from: 'Alex <alex@client.com>',
        senderEmail: 'alex@client.com',
        subject: 'Sync',
        isMeetingRequest: true,
        requestedDurationMinutes: 30,
        durationSource: 'default_preference',
        isDateAmbiguous: false,
        confidence: 'high',
        extractedVia: 'deterministic_parser',
      },
      suggestedSlots: [
        {
          slotId: 's1',
          startIso: '2026-12-15T09:00:00-05:00',
          endIso: '2026-12-15T09:30:00-05:00',
          startMs: 1,
          endMs: 2,
          localLabel: 'Tue 9:00 AM',
          dayLabel: 'Tue, Dec 15',
          durationMinutes: 30,
          score: 100,
          reason: 'open',
        },
      ],
      operations: [],
      readyOperationCount: 0,
      blockedOperationCount: 0,
      warnings: [],
      summary: 'Ready',
      replyDraft: {
        to: 'alex@client.com',
        subject: 'Re: Sync',
        bodyText: 'Options...',
        status: 'draft_saved_in_gmail',
        createdAtMs: 1,
        includesSlotsCount: 3,
      },
      createdAtMs: 1,
    },
  });
  assert.ok(summary.includes('prepared for your approval before sending reply'));
});
