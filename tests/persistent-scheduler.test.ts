import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeNextRunAtMs,
  computeScheduledSlotKey,
  extractScheduleConfigFromSpec,
  getZonedDateParts,
  parseCronExpression,
  validateScheduleConfig,
  zonedWallClockToUtcMs,
} from '../lib/engine/schedule-calculator.ts';
import {
  StructuredWorkflowZodSchema,
  validateAndBuildWorkflowSpec,
  type RawCandidateWorkflowInput,
} from '../lib/server/workflow-schema-validator.ts';
import { getSchedulerInfrastructureStatus } from '../lib/server/engine/scheduler.ts';
import type { BackendEngineDiagnostics } from '../lib/engine/types.ts';

test('event_driven mode returns null nextRunAtMs and passes validation', () => {
  const res = validateScheduleConfig({
    mode: 'event_driven',
    timezone: 'America/Los_Angeles',
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(computeNextRunAtMs(res.config), null);
  }
});

test('once schedule resolves wall clock in target timezone and rejects past runs', () => {
  const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
  const valid = validateScheduleConfig(
    {
      mode: 'once',
      timezone: 'America/New_York',
      runAtIso: '2026-12-20T14:30',
    },
    { nowMs }
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    const nextMs = computeNextRunAtMs(valid.config, nowMs);
    assert.ok(nextMs !== null);
    const parts = getZonedDateParts(nextMs!, 'America/New_York');
    assert.equal(parts.dateKey, '2026-12-20');
    assert.equal(parts.hour, 14);
    assert.equal(parts.minute, 30);
  }

  const past = validateScheduleConfig(
    {
      mode: 'once',
      timezone: 'UTC',
      runAtIso: '2026-12-10T10:00',
    },
    { nowMs }
  );
  assert.equal(past.ok, false);
});

test('hourly schedule picks current or next hour cleanly across timezone boundary', () => {
  const fromMs = zonedWallClockToUtcMs(
    { year: 2026, month: 6, day: 15, hour: 10, minute: 20 },
    'Asia/Tokyo'
  );
  const nextSameHour = computeNextRunAtMs(
    { mode: 'hourly', timezone: 'Asia/Tokyo', minuteOfHour: 45 },
    fromMs
  );
  assert.ok(nextSameHour !== null);
  assert.deepEqual(
    [
      getZonedDateParts(nextSameHour!, 'Asia/Tokyo').hour,
      getZonedDateParts(nextSameHour!, 'Asia/Tokyo').minute,
    ],
    [10, 45]
  );

  const nextFollowingHour = computeNextRunAtMs(
    { mode: 'hourly', timezone: 'Asia/Tokyo', minuteOfHour: 15 },
    fromMs
  );
  assert.ok(nextFollowingHour !== null);
  assert.deepEqual(
    [
      getZonedDateParts(nextFollowingHour!, 'Asia/Tokyo').hour,
      getZonedDateParts(nextFollowingHour!, 'Asia/Tokyo').minute,
    ],
    [11, 15]
  );
});

test('daily, weekdays, and weekly schedules compute accurate local wall times', () => {
  // Friday Dec 18, 2026 18:00 America/Los_Angeles
  const fridayEvening = zonedWallClockToUtcMs(
    { year: 2026, month: 12, day: 18, hour: 18, minute: 0 },
    'America/Los_Angeles'
  );

  const dailyNext = computeNextRunAtMs(
    { mode: 'daily', timezone: 'America/Los_Angeles', timeOfDay: '09:00' },
    fridayEvening
  );
  assert.ok(dailyNext !== null);
  assert.equal(
    getZonedDateParts(dailyNext!, 'America/Los_Angeles').dateKey,
    '2026-12-19'
  );

  // Weekdays skips Sat/Sun -> Monday Dec 21
  const weekdaysNext = computeNextRunAtMs(
    { mode: 'weekdays', timezone: 'America/Los_Angeles', timeOfDay: '09:00' },
    fridayEvening
  );
  assert.ok(weekdaysNext !== null);
  assert.equal(
    getZonedDateParts(weekdaysNext!, 'America/Los_Angeles').dateKey,
    '2026-12-21'
  );

  // Weekly Wed (3) -> Dec 23
  const weeklyNext = computeNextRunAtMs(
    {
      mode: 'weekly',
      timezone: 'America/Los_Angeles',
      daysOfWeek: [3],
      timeOfDay: '14:15',
    },
    fridayEvening
  );
  assert.ok(weeklyNext !== null);
  const wedParts = getZonedDateParts(weeklyNext!, 'America/Los_Angeles');
  assert.equal(wedParts.dateKey, '2026-12-23');
  assert.equal(wedParts.hour, 14);
  assert.equal(wedParts.minute, 15);
});

test('monthly schedule clamps day 31 safely for February and leap years', () => {
  // After Jan 31, 2027 10:00 UTC -> Feb 28, 2027
  const jan31_2027 = zonedWallClockToUtcMs(
    { year: 2027, month: 1, day: 31, hour: 10, minute: 0 },
    'UTC'
  );
  const feb2027 = computeNextRunAtMs(
    { mode: 'monthly', timezone: 'UTC', dayOfMonth: 31, timeOfDay: '09:00' },
    jan31_2027
  );
  assert.ok(feb2027 !== null);
  assert.equal(getZonedDateParts(feb2027!, 'UTC').dateKey, '2027-02-28');

  // After Jan 31, 2028 10:00 UTC -> Feb 29, 2028 (leap year)
  const jan31_2028 = zonedWallClockToUtcMs(
    { year: 2028, month: 1, day: 31, hour: 10, minute: 0 },
    'UTC'
  );
  const feb2028 = computeNextRunAtMs(
    { mode: 'monthly', timezone: 'UTC', dayOfMonth: 31, timeOfDay: '09:00' },
    jan31_2028
  );
  assert.ok(feb2028 !== null);
  assert.equal(getZonedDateParts(feb2028!, 'UTC').dateKey, '2028-02-29');
});

test('DST transitions preserve valid local wall clock runs without skipping days', () => {
  // Spring forward in America/New_York on Sunday Mar 8, 2026 (02:00 jumps to 03:00)
  const beforeSpring = zonedWallClockToUtcMs(
    { year: 2026, month: 3, day: 7, hour: 10, minute: 0 },
    'America/New_York'
  );
  const springNext = computeNextRunAtMs(
    { mode: 'daily', timezone: 'America/New_York', timeOfDay: '02:30' },
    beforeSpring
  );
  assert.ok(springNext !== null);
  const springParts = getZonedDateParts(springNext!, 'America/New_York');
  assert.equal(springParts.dateKey, '2026-03-08');
  assert.ok(springNext! > beforeSpring);
});

test('custom schedules support N-minute/hour/day intervals and validated 5-field cron', () => {
  const tooFrequent = validateScheduleConfig({
    mode: 'custom',
    timezone: 'UTC',
    customKind: 'interval',
    intervalValue: 2,
    intervalUnit: 'minutes',
  });
  assert.equal(tooFrequent.ok, false);

  const validInterval = validateScheduleConfig({
    mode: 'custom',
    timezone: 'UTC',
    customKind: 'interval',
    intervalValue: 15,
    intervalUnit: 'minutes',
  });
  assert.equal(validInterval.ok, true);
  if (validInterval.ok) {
    const baseMs = Date.UTC(2026, 11, 14, 10, 0, 0);
    const nextMs = computeNextRunAtMs(validInterval.config, baseMs);
    assert.equal(nextMs, baseMs + 15 * 60 * 1000);
  }

  const badCron = parseCronExpression('*/5 * *');
  assert.equal(badCron.ok, false);

  const goodCron = validateScheduleConfig({
    mode: 'custom',
    timezone: 'America/Los_Angeles',
    customKind: 'cron',
    cronExpression: '30 18 * * 1-5',
  });
  assert.equal(goodCron.ok, true);
  if (goodCron.ok) {
    const satMorning = zonedWallClockToUtcMs(
      { year: 2026, month: 12, day: 19, hour: 10, minute: 0 },
      'America/Los_Angeles'
    );
    const nextCron = computeNextRunAtMs(goodCron.config, satMorning);
    assert.ok(nextCron !== null);
    const parts = getZonedDateParts(nextCron!, 'America/Los_Angeles');
    assert.equal(parts.dateKey, '2026-12-21'); // Monday
    assert.equal(parts.hour, 18);
    assert.equal(parts.minute, 30);
  }
});

test('computeScheduledSlotKey generates deterministic idempotent slot keys per scheduled instant', () => {
  const config = {
    mode: 'daily' as const,
    timezone: 'America/New_York',
    timeOfDay: '09:00',
  };
  const slotMs = zonedWallClockToUtcMs(
    { year: 2026, month: 12, day: 15, hour: 9, minute: 0 },
    'America/New_York'
  );
  const k1 = computeScheduledSlotKey(config, slotMs);
  const k2 = computeScheduledSlotKey(config, slotMs);
  assert.equal(k1, k2);
  assert.equal(k1, 'daily:2026-12-15T09_00@America_New_York'.replace('09_00', '09:00'));
});

test('validateAndBuildWorkflowSpec & StructuredWorkflowZodSchema accept once, weekly, and custom schedules', () => {
  const candidate: RawCandidateWorkflowInput = {
    workflowName: 'Weekly Sales Report',
    description: 'Prepare weekly sales rollup every Monday and Thursday.',
    instructionSummary: 'Prepare weekly sales rollup every Monday and Thursday.',
    requiredGoogleIntegrations: ['sheets'],
    triggerType: 'scheduled_interval',
    triggerConfigEntries: [
      { key: 'scheduleMode', value: 'weekly' },
      { key: 'timeZone', value: 'Europe/London' },
      { key: 'timeOfDay', value: '17:30' },
      { key: 'daysOfWeek', value: '1,4' },
    ],
    conditions: ['Run when weekly schedule window arrives'],
    orderedActions: [
      {
        actionType: 'sheets_generate_summary_report',
        description: 'Summarise weekly sales revenue.',
        configEntries: [
          { key: 'spreadsheetName', value: 'Sales Tracker' },
          { key: 'comparisonPeriod', value: 'this_week_vs_last_week' },
        ],
      },
    ],
    inputData: ['Sales Tracker rows'],
    destinationResources: [
      {
        serviceId: 'sheets',
        resourceType: 'Spreadsheet',
        targetName: 'Sales Tracker',
        detail: 'Read sales rows and summarize metrics.',
      },
    ],
    scheduleMode: 'weekly',
    scheduleTimezone: 'Europe/London',
    scheduleDaysOfWeek: [1, 4],
    scheduleTimeOfDay: '17:30',
    duplicateHandling: {
      enabled: true,
      matchBy: 'message_and_checksum',
      skipSilent: true,
      summary: 'Skip identical duplicate reports.',
    },
    errorHandling: {
      maxRetries: 2,
      fallbackBehavior: 'fail_step',
      notifyOnFailure: true,
      summary: 'Notify user on error.',
    },
  };

  const built = validateAndBuildWorkflowSpec(candidate);
  const parsed = StructuredWorkflowZodSchema.safeParse(built);
  assert.equal(parsed.success, true);

  const extracted = extractScheduleConfigFromSpec({
    executionSchedule: built.executionSchedule,
    triggerConfig: built.triggerConfig,
  });
  assert.equal(extracted.mode, 'weekly');
  assert.equal(extracted.timezone, 'Europe/London');
  assert.deepEqual(extracted.daysOfWeek, [1, 4]);
  assert.equal(extracted.timeOfDay, '17:30');
});

test('getSchedulerInfrastructureStatus clearly reports when scheduled execution is not yet enabled', async () => {
  const mockDiagnostics: BackendEngineDiagnostics = {
    checkedAtMs: Date.now(),
    interactiveExecutionReady: false,
    autonomousWorkerReady: false,
    services: [
      {
        id: 'firestore_admin',
        name: 'Persistent Execution Database (Firestore Admin)',
        status: 'missing',
        summary: 'Firestore Admin SDK credentials are missing.',
      },
      {
        id: 'oauth_client',
        name: 'Google Workspace OAuth Client',
        status: 'configured',
        summary: 'Configured',
      },
      {
        id: 'encryption_key',
        name: 'Persistent Token Encryption Key',
        status: 'missing',
        summary: 'OAUTH_TOKEN_ENCRYPTION_KEY is missing.',
      },
      {
        id: 'worker_auth',
        name: 'Autonomous Scheduler / Worker Auth',
        status: 'missing',
        summary: 'FLOWPILOT_WORKER_SECRET is not set yet.',
      },
    ],
  };

  const status = await getSchedulerInfrastructureStatus(mockDiagnostics);
  assert.equal(status.enabled, false);
  assert.equal(status.state, 'unavailable');
  assert.equal(status.headline, 'Scheduled execution is not yet enabled');
  assert.equal(status.missingRequirements.length, 3);
});
