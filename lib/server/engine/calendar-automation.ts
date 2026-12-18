import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { generateContentWithFallback } from '@/lib/server/gemini-client';
import { safeLogWarn } from '@/lib/server/redact';
import type {
  CalendarActionOperationKind,
  CalendarAppliedChangeRecord,
  CalendarAttendeeInfo,
  CalendarAuditLogEntry,
  CalendarAvailabilityReport,
  CalendarAvailableSlot,
  CalendarBusyBlock,
  CalendarConflictRecord,
  CalendarEventRecord,
  CalendarListItemInfo,
  CalendarPlannedOperation,
  CalendarPreviewPlan,
  CalendarRecurringScope,
  CalendarReminderConfig,
  CalendarReminderMethod,
  CalendarReportSummary,
  CalendarSchedulePreferences,
  CalendarSchedulingReplyDraft,
  CalendarSendUpdatesMode,
  CalendarUserDecision,
  EmailSchedulingRequestDetails,
} from '@/lib/engine/calendar-types';
import type { FetchedGmailItem, WorkflowExecutionContext } from './types';

export type CalendarApiFetcher = (req: {
  url: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  requiredScopes?: string[];
}) => Promise<Response>;

const CALENDAR_READ_SCOPES = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
];

const CALENDAR_WRITE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events',
];

const WEEKDAY_NAME_TO_NUM: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(
  preferred?: unknown,
  calendarTimeZone?: unknown
): string {
  if (isValidIanaTimeZone(preferred)) return preferred.trim();
  if (isValidIanaTimeZone(calendarTimeZone)) return calendarTimeZone.trim();
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidIanaTimeZone(resolved) && resolved !== 'UTC') {
      return resolved;
    }
  } catch {
    // Ignore Intl lookup errors
  }
  return 'America/Los_Angeles';
}

export function normalizeWorkingDays(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    const nums = raw
      .map((item) => {
        if (typeof item === 'number' && Number.isInteger(item)) {
          return item >= 0 && item <= 6 ? item : -1;
        }
        if (typeof item === 'string') {
          const trimmed = item.trim().toLowerCase();
          if (/^[0-6]$/.test(trimmed)) return Number.parseInt(trimmed, 10);
          return WEEKDAY_NAME_TO_NUM[trimmed] ?? -1;
        }
        return -1;
      })
      .filter((n) => n >= 0 && n <= 6);
    if (nums.length > 0) {
      return Array.from(new Set(nums)).sort((a, b) => a - b);
    }
  }

  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim().toLowerCase();
    if (/mon\s*[-–to]+\s*fri|weekdays?/i.test(trimmed)) {
      return [1, 2, 3, 4, 5];
    }
    if (/every\s*day|all\s*days|daily/i.test(trimmed)) {
      return [0, 1, 2, 3, 4, 5, 6];
    }
    const tokens = trimmed
      .split(/[,;\s/|]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const nums = tokens
      .map((t) => {
        if (/^[0-6]$/.test(t)) return Number.parseInt(t, 10);
        return WEEKDAY_NAME_TO_NUM[t] ?? -1;
      })
      .filter((n) => n >= 0 && n <= 6);
    if (nums.length > 0) {
      return Array.from(new Set(nums)).sort((a, b) => a - b);
    }
  }

  return [1, 2, 3, 4, 5];
}

export function formatWorkingDaysLabel(days: number[]): string {
  const unique = Array.from(new Set(days)).sort((a, b) => a - b);
  if (unique.length === 5 && unique.join(',') === '1,2,3,4,5') {
    return 'Mon–Fri';
  }
  if (unique.length === 7) return 'Every day';
  return unique.map((d) => WEEKDAY_SHORT[d] ?? String(d)).join(', ');
}

export function parseTimeHHMM(
  raw: unknown,
  fallback: string
): { hhmm: string; hour: number; minute: number; totalMinutes: number } {
  const str = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  const ampmMatch = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(str);
  if (ampmMatch) {
    let hour = Number.parseInt(ampmMatch[1], 10);
    const minute = Number.parseInt(ampmMatch[2] || '0', 10);
    const meridiem = ampmMatch[3].toLowerCase();
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return {
        hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        hour,
        minute,
        totalMinutes: hour * 60 + minute,
      };
    }
  }
  const match24 = /^(\d{1,2}):(\d{2})$/.exec(str);
  if (match24) {
    const hour = Number.parseInt(match24[1], 10);
    const minute = Number.parseInt(match24[2], 10);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return {
        hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        hour,
        minute,
        totalMinutes: hour * 60 + minute,
      };
    }
  }
  const fb = /^(\d{1,2}):(\d{2})$/.exec(fallback);
  const fh = fb ? Number.parseInt(fb[1], 10) : 9;
  const fm = fb ? Number.parseInt(fb[2], 10) : 0;
  return {
    hhmm: `${String(fh).padStart(2, '0')}:${String(fm).padStart(2, '0')}`,
    hour: fh,
    minute: fm,
    totalMinutes: fh * 60 + fm,
  };
}

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
  second: number;
}

const WEEKDAY_EN_SHORT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedDateParts(
  epochMs: number,
  timeZone: string
): ZonedDateParts {
  const safeTz = normalizeTimeZone(timeZone);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(epochMs));
  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      lookup[part.type] = part.value;
    }
  }
  const rawHour = Number.parseInt(lookup.hour || '0', 10);
  return {
    year: Number.parseInt(lookup.year || '1970', 10),
    month: Number.parseInt(lookup.month || '1', 10),
    day: Number.parseInt(lookup.day || '1', 10),
    weekday: WEEKDAY_EN_SHORT_MAP[lookup.weekday || 'Mon'] ?? 1,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number.parseInt(lookup.minute || '0', 10),
    second: Number.parseInt(lookup.second || '0', 10),
  };
}

export function getTimeZoneOffsetMinutesAtEpoch(
  epochMs: number,
  timeZone: string
): number {
  const p = getZonedDateParts(epochMs, timeZone);
  const asUtcMs = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second
  );
  return Math.round((asUtcMs - epochMs) / 60_000);
}

/**
 * Converts wall-clock date/time in an IANA timezone to exact UTC epoch milliseconds,
 * iteratively converging to stay accurate across DST boundaries.
 */
export function zonedWallTimeToEpochMs(
  wall: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second?: number;
  },
  timeZone: string
): number {
  const targetUtcApprox = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second ?? 0
  );
  let guessMs = targetUtcApprox;
  for (let i = 0; i < 3; i += 1) {
    const offsetMin = getTimeZoneOffsetMinutesAtEpoch(guessMs, timeZone);
    const nextGuess = targetUtcApprox - offsetMin * 60_000;
    if (Math.abs(nextGuess - guessMs) < 1_000) {
      guessMs = nextGuess;
      break;
    }
    guessMs = nextGuess;
  }
  return guessMs;
}

export function formatIsoOffsetInTimeZone(
  epochMs: number,
  timeZone: string
): string {
  const safeTz = normalizeTimeZone(timeZone);
  const p = getZonedDateParts(epochMs, safeTz);
  const offsetMinutes = getTimeZoneOffsetMinutesAtEpoch(epochMs, safeTz);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMinutes);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return (
    `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}` +
    `T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}` +
    `${sign}${offH}:${offM}`
  );
}

export function formatLocalDateTimeLabel(
  epochMs: number,
  timeZone: string
): string {
  const safeTz = normalizeTimeZone(timeZone);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(epochMs));
}

export function formatLocalTimeOnlyLabel(
  epochMs: number,
  timeZone: string
): string {
  const safeTz = normalizeTimeZone(timeZone);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(epochMs));
}

export function formatLocalRangeLabel(
  startMs: number,
  endMs: number,
  timeZone: string
): string {
  const safeTz = normalizeTimeZone(timeZone);
  const startParts = getZonedDateParts(startMs, safeTz);
  const endParts = getZonedDateParts(endMs, safeTz);
  const sameDay =
    startParts.year === endParts.year &&
    startParts.month === endParts.month &&
    startParts.day === endParts.day;

  const dayPart = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(startMs));

  if (sameDay) {
    const startTime = formatLocalTimeOnlyLabel(startMs, safeTz);
    const endTimeWithTz = new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(endMs));
    return `${dayPart}, ${startTime} – ${endTimeWithTz}`;
  }

  return `${formatLocalDateTimeLabel(startMs, safeTz)} – ${formatLocalDateTimeLabel(endMs, safeTz)}`;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.max(min, Math.min(max, Math.round(val)));
  }
  if (typeof val === 'string' && val.trim()) {
    const parsed = Number.parseInt(val.trim(), 10);
    if (Number.isFinite(parsed)) {
      return Math.max(min, Math.min(max, parsed));
    }
  }
  return fallback;
}

function normalizeReminderMethod(raw: unknown): CalendarReminderMethod {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'email') return 'email';
    if (lower === 'both' || lower === 'popup_and_email') return 'both';
    if (lower === 'default' || lower === 'calendar_default') return 'default';
  }
  return 'popup';
}

function normalizeSendUpdates(raw: unknown): CalendarSendUpdatesMode {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'none' || lower === 'false' || lower === 'silent') return 'none';
    if (lower === 'externalonly' || lower === 'external_only' || lower === 'external') {
      return 'externalOnly';
    }
  }
  return 'all';
}

function normalizeRecurringScope(raw: unknown): CalendarRecurringScope {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'series' || lower === 'entire_series' || lower === 'all') {
      return 'series';
    }
  }
  return 'single_instance';
}

export function resolveCalendarSchedulePreferences(input: {
  stepConfig?: Record<string, unknown>;
  triggerConfig?: Record<string, unknown>;
  resolvedCalendar?: CalendarListItemInfo;
  accountEmail?: string;
}): CalendarSchedulePreferences {
  const stepCfg = input.stepConfig ?? {};
  const trigCfg = input.triggerConfig ?? {};
  const pick = <T = unknown>(key: string): T | undefined =>
    (stepCfg[key] !== undefined ? stepCfg[key] : trigCfg[key]) as T | undefined;

  const rawCalId = pick<string>('calendarId');
  const rawCalName = pick<string>('calendarName');
  const rawEmail = pick<string>('calendarAccountEmail');
  const rawTz =
    pick<string>('timeZone') ??
    (typeof trigCfg.timezoneHint === 'string' ? trigCfg.timezoneHint : undefined);

  const timeZone = normalizeTimeZone(rawTz, input.resolvedCalendar?.timeZone);

  const startParsed = parseTimeHHMM(pick('workingHoursStart'), '09:00');
  const endParsed = parseTimeHHMM(pick('workingHoursEnd'), '17:00');
  const safeEndParsed =
    endParsed.totalMinutes > startParsed.totalMinutes
      ? endParsed
      : parseTimeHHMM('17:00', '17:00');

  const workingDays = normalizeWorkingDays(pick('workingDays'));
  const durationMinutes = clampInt(pick('durationMinutes'), 30, 5, 480);
  const bufferMinutes = clampInt(pick('bufferMinutes'), 15, 0, 180);
  const reminderMinutes = clampInt(pick('reminderMinutes'), 15, 0, 40320);
  const reminderMethod = normalizeReminderMethod(pick('reminderMethod'));
  const rawUseDefault = pick('useDefaultReminders');
  const useDefaultReminders =
    reminderMethod === 'default'
      ? true
      : rawUseDefault === true || rawUseDefault === 'true';

  const sendUpdates = normalizeSendUpdates(pick('sendUpdates'));
  const recurringScope = normalizeRecurringScope(pick('recurringScope'));
  const lookaheadHours = clampInt(pick('lookaheadHours'), 72, 1, 720);

  const calendarId =
    input.resolvedCalendar?.id ||
    (typeof rawCalId === 'string' && rawCalId.trim() ? rawCalId.trim() : 'primary');
  const calendarName =
    input.resolvedCalendar?.summary ||
    (typeof rawCalName === 'string' && rawCalName.trim()
      ? rawCalName.trim()
      : calendarId === 'primary'
        ? 'Primary calendar'
        : calendarId);

  return {
    calendarId,
    calendarName,
    calendarAccountEmail:
      (typeof rawEmail === 'string' && rawEmail.trim()) ||
      input.resolvedCalendar?.accountEmail ||
      input.accountEmail,
    timeZone,
    workingHoursStart: startParsed.hhmm,
    workingHoursEnd: safeEndParsed.hhmm,
    workingDays,
    durationMinutes,
    bufferMinutes,
    reminderMinutes,
    reminderMethod,
    useDefaultReminders,
    sendUpdates,
    recurringScope,
    lookaheadHours,
  };
}

export function buildCalendarReminderConfig(
  prefs: CalendarSchedulePreferences
): CalendarReminderConfig {
  if (prefs.useDefaultReminders || prefs.reminderMethod === 'default') {
    return { useDefault: true, overrides: [] };
  }
  const overrides: CalendarReminderConfig['overrides'] = [];
  if (prefs.reminderMethod === 'popup' || prefs.reminderMethod === 'both') {
    overrides.push({ method: 'popup', minutes: prefs.reminderMinutes });
  }
  if (prefs.reminderMethod === 'email' || prefs.reminderMethod === 'both') {
    overrides.push({ method: 'email', minutes: prefs.reminderMinutes });
  }
  if (overrides.length === 0) {
    overrides.push({ method: 'popup', minutes: prefs.reminderMinutes });
  }
  return { useDefault: false, overrides };
}

export function describeReminderConfig(config: CalendarReminderConfig): string {
  if (config.useDefault || config.overrides.length === 0) {
    return 'Calendar default reminders';
  }
  return config.overrides
    .map((o) => `${o.minutes}m before via ${o.method === 'email' ? 'Email' : 'Notification'}`)
    .join(' + ');
}

export async function listUserCalendars(
  apiFetch: CalendarApiFetcher,
  accountEmail?: string
): Promise<CalendarListItemInfo[]> {
  const res = await apiFetch({
    url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader&maxResults=100',
    method: 'GET',
    requiredScopes: CALENDAR_READ_SCOPES,
  });
  const data = (await res.json()) as {
    items?: Array<{
      id?: string;
      summary?: string;
      summaryOverride?: string;
      primary?: boolean;
      timeZone?: string;
      accessRole?: string;
      backgroundColor?: string;
    }>;
  };
  const items = data.items ?? [];
  return items
    .filter((item) => Boolean(item.id))
    .map((item) => ({
      id: item.id!,
      summary: item.summaryOverride || item.summary || item.id!,
      primary: Boolean(item.primary),
      timeZone: isValidIanaTimeZone(item.timeZone) ? item.timeZone.trim() : 'UTC',
      accessRole: item.accessRole,
      backgroundColor: item.backgroundColor,
      accountEmail,
    }));
}

export async function resolveCalendarAccountAndList(
  apiFetch: CalendarApiFetcher,
  prefs: Pick<CalendarSchedulePreferences, 'calendarId' | 'calendarName'>,
  accountEmail?: string
): Promise<{
  calendars: CalendarListItemInfo[];
  selectedCalendar: CalendarListItemInfo;
}> {
  const calendars = await listUserCalendars(apiFetch, accountEmail);
  if (calendars.length === 0) {
    return {
      calendars: [],
      selectedCalendar: {
        id: prefs.calendarId || 'primary',
        summary: prefs.calendarName || 'Primary calendar',
        primary: (prefs.calendarId || 'primary') === 'primary',
        timeZone: 'America/Los_Angeles',
        accountEmail,
      },
    };
  }

  const wantedId = prefs.calendarId.trim().toLowerCase();
  const wantedName = prefs.calendarName.trim().toLowerCase();

  const byId =
    wantedId && wantedId !== 'primary'
      ? calendars.find((c) => c.id.toLowerCase() === wantedId)
      : undefined;
  const byExactName =
    !byId && wantedName && !/^primary(\s+calendar)?$/i.test(wantedName)
      ? calendars.find((c) => c.summary.toLowerCase() === wantedName)
      : undefined;
  const byPartialName =
    !byId && !byExactName && wantedName && !/^primary(\s+calendar)?$/i.test(wantedName)
      ? calendars.find((c) => c.summary.toLowerCase().includes(wantedName))
      : undefined;
  const primaryCal = calendars.find((c) => c.primary) ?? calendars[0];

  const selectedCalendar = byId || byExactName || byPartialName || primaryCal;
  return { calendars, selectedCalendar };
}

interface RawGoogleCalendarEvent {
  id?: string;
  summary?: string;
  description?: string;
  location?: string;
  status?: string;
  transparency?: string;
  iCalUID?: string;
  recurringEventId?: string;
  recurrence?: string[];
  originalStartTime?: { dateTime?: string; date?: string; timeZone?: string };
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: Array<{
    email?: string;
    displayName?: string;
    responseStatus?: string;
    self?: boolean;
    organizer?: boolean;
  }>;
  reminders?: {
    useDefault?: boolean;
    overrides?: Array<{ method?: string; minutes?: number }>;
  };
  htmlLink?: string;
  hangoutLink?: string;
}

function parseAllDayBoundaryMs(dateStr: string, timeZone: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) {
    const parsed = Date.parse(dateStr);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return zonedWallTimeToEpochMs(
    {
      year: Number.parseInt(m[1], 10),
      month: Number.parseInt(m[2], 10),
      day: Number.parseInt(m[3], 10),
      hour: 0,
      minute: 0,
      second: 0,
    },
    timeZone
  );
}

export function normalizeGoogleCalendarEvent(
  raw: RawGoogleCalendarEvent,
  calendarId: string,
  timeZone: string
): CalendarEventRecord | null {
  if (!raw.id) return null;
  const isAllDay = Boolean(raw.start?.date && !raw.start?.dateTime);
  const startIso = raw.start?.dateTime || raw.start?.date || '';
  const endIso = raw.end?.dateTime || raw.end?.date || '';

  const startMs = isAllDay
    ? parseAllDayBoundaryMs(startIso, timeZone)
    : Date.parse(startIso);
  const endMs = isAllDay
    ? parseAllDayBoundaryMs(endIso || startIso, timeZone)
    : Date.parse(endIso || startIso);

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return null;
  }

  const attendees: CalendarAttendeeInfo[] = (raw.attendees ?? [])
    .filter((a) => Boolean(a.email))
    .map((a) => ({
      email: a.email!.trim(),
      ...(a.displayName ? { displayName: a.displayName } : {}),
      ...(a.responseStatus ? { responseStatus: a.responseStatus } : {}),
      ...(a.self !== undefined ? { self: Boolean(a.self) } : {}),
      ...(a.organizer !== undefined ? { organizer: Boolean(a.organizer) } : {}),
    }));

  const isRecurring = Boolean(
    raw.recurringEventId || (raw.recurrence && raw.recurrence.length > 0)
  );

  const reminders: CalendarReminderConfig | undefined = raw.reminders
    ? {
        useDefault: Boolean(raw.reminders.useDefault),
        overrides: (raw.reminders.overrides ?? [])
          .filter(
            (o) =>
              (o.method === 'popup' || o.method === 'email') &&
              typeof o.minutes === 'number'
          )
          .map((o) => ({
            method: o.method as 'popup' | 'email',
            minutes: o.minutes!,
          })),
      }
    : undefined;

  return {
    id: raw.id,
    calendarId,
    summary: raw.summary?.trim() || '(No title)',
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.location ? { location: raw.location } : {}),
    startIso,
    endIso,
    startMs,
    endMs,
    isAllDay,
    status: raw.status || 'confirmed',
    transparency: raw.transparency === 'transparent' ? 'transparent' : 'opaque',
    ...(raw.iCalUID ? { iCalUID: raw.iCalUID } : {}),
    ...(raw.recurringEventId ? { recurringEventId: raw.recurringEventId } : {}),
    ...(raw.originalStartTime?.dateTime || raw.originalStartTime?.date
      ? {
          originalStartTimeIso:
            raw.originalStartTime.dateTime || raw.originalStartTime.date,
        }
      : {}),
    ...(raw.recurrence ? { recurrenceRules: raw.recurrence } : {}),
    isRecurring,
    attendees,
    attendeeCount: attendees.length,
    ...(reminders ? { reminders } : {}),
    ...(raw.htmlLink ? { htmlLink: raw.htmlLink } : {}),
    ...(raw.hangoutLink ? { hangoutLink: raw.hangoutLink } : {}),
    localRangeLabel: isAllDay
      ? `${startIso} (All day)`
      : formatLocalRangeLabel(startMs, endMs, timeZone),
  };
}

export async function readCalendarEvents(
  apiFetch: CalendarApiFetcher,
  params: {
    calendarId: string;
    timeMinIso: string;
    timeMaxIso: string;
    timeZone: string;
    singleEvents?: boolean;
    maxEvents?: number;
    q?: string;
  }
): Promise<CalendarEventRecord[]> {
  const calendarId = params.calendarId || 'primary';
  const maxEvents = clampInt(params.maxEvents, 250, 1, 1000);
  const events: CalendarEventRecord[] = [];
  let pageToken: string | undefined;

  do {
    const url = new URL(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`
    );
    url.searchParams.set('singleEvents', params.singleEvents === false ? 'false' : 'true');
    if (params.singleEvents !== false) {
      url.searchParams.set('orderBy', 'startTime');
    }
    url.searchParams.set('timeMin', params.timeMinIso);
    url.searchParams.set('timeMax', params.timeMaxIso);
    url.searchParams.set('timeZone', params.timeZone);
    url.searchParams.set('maxResults', String(Math.min(250, maxEvents - events.length)));
    if (params.q && params.q.trim()) {
      url.searchParams.set('q', params.q.trim());
    }
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    const res = await apiFetch({
      url: url.toString(),
      method: 'GET',
      requiredScopes: CALENDAR_READ_SCOPES,
    });
    const data = (await res.json()) as {
      items?: RawGoogleCalendarEvent[];
      nextPageToken?: string;
    };
    for (const raw of data.items ?? []) {
      const normalized = normalizeGoogleCalendarEvent(raw, calendarId, params.timeZone);
      if (normalized && normalized.status !== 'cancelled') {
        events.push(normalized);
      }
      if (events.length >= maxEvents) break;
    }
    pageToken = data.nextPageToken;
  } while (pageToken && events.length < maxEvents);

  events.sort((a, b) => a.startMs - b.startMs);
  return events;
}

export async function fetchCalendarEventById(
  apiFetch: CalendarApiFetcher,
  calendarId: string,
  eventId: string,
  timeZone: string
): Promise<CalendarEventRecord | null> {
  const res = await apiFetch({
    url: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId || 'primary')}/events/${encodeURIComponent(eventId)}`,
    method: 'GET',
    requiredScopes: CALENDAR_READ_SCOPES,
  });
  const raw = (await res.json()) as RawGoogleCalendarEvent;
  return normalizeGoogleCalendarEvent(raw, calendarId || 'primary', timeZone);
}

export async function queryCalendarFreeBusy(
  apiFetch: CalendarApiFetcher,
  params: {
    calendarIds: string[];
    timeMinIso: string;
    timeMaxIso: string;
    timeZone: string;
  }
): Promise<CalendarBusyBlock[]> {
  const uniqueIds = Array.from(
    new Set(params.calendarIds.map((id) => id.trim()).filter(Boolean))
  );
  if (uniqueIds.length === 0) uniqueIds.push('primary');

  const res = await apiFetch({
    url: 'https://www.googleapis.com/calendar/v3/freeBusy',
    method: 'POST',
    requiredScopes: CALENDAR_READ_SCOPES,
    body: {
      timeMin: params.timeMinIso,
      timeMax: params.timeMaxIso,
      timeZone: params.timeZone,
      items: uniqueIds.map((id) => ({ id })),
    },
  });
  const data = (await res.json()) as {
    calendars?: Record<
      string,
      {
        busy?: Array<{ start?: string; end?: string }>;
        errors?: Array<{ domain?: string; reason?: string }>;
      }
    >;
  };

  const blocks: CalendarBusyBlock[] = [];
  for (const calId of uniqueIds) {
    const entry = data.calendars?.[calId];
    for (const item of entry?.busy ?? []) {
      if (!item.start || !item.end) continue;
      const startMs = Date.parse(item.start);
      const endMs = Date.parse(item.end);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        blocks.push({
          calendarId: calId,
          startIso: item.start,
          endIso: item.end,
          startMs,
          endMs,
        });
      }
    }
  }
  blocks.sort((a, b) => a.startMs - b.startMs);
  return blocks;
}

function isBlockingEvent(
  event: CalendarEventRecord,
  options?: { includeAllDay?: boolean; includeDeclined?: boolean }
): boolean {
  if (event.status === 'cancelled') return false;
  if (event.transparency === 'transparent') return false;
  if (!options?.includeAllDay && event.isAllDay) return false;
  if (!options?.includeDeclined) {
    const selfAttendee = event.attendees.find((a) => a.self);
    if (selfAttendee?.responseStatus === 'declined') {
      return false;
    }
  }
  return event.endMs > event.startMs;
}

export function detectCalendarConflicts(
  events: CalendarEventRecord[],
  bufferMinutes: number,
  timeZone: string,
  options?: { includeAllDay?: boolean; includeDeclined?: boolean }
): CalendarConflictRecord[] {
  const safeBufferMin = Math.max(0, Math.round(bufferMinutes));
  const active = events
    .filter((ev) => isBlockingEvent(ev, options))
    .slice()
    .sort((a, b) => a.startMs - b.startMs);

  const conflicts: CalendarConflictRecord[] = [];
  const seenPairs = new Set<string>();

  for (let i = 0; i < active.length; i += 1) {
    const a = active[i];
    for (let j = i + 1; j < active.length; j += 1) {
      const b = active[j];
      const bufferMs = safeBufferMin * 60_000;
      if (b.startMs >= a.endMs + bufferMs) {
        break;
      }
      const pairKey = `${a.id}::${b.id}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const overlapStartMs = Math.max(a.startMs, b.startMs);
      const overlapEndMs = Math.min(a.endMs, b.endMs);
      const isDirectOverlap = overlapEndMs > overlapStartMs;
      const overlapMinutes = isDirectOverlap
        ? Math.max(1, Math.round((overlapEndMs - overlapStartMs) / 60_000))
        : 0;
      const gapMinutes = isDirectOverlap
        ? 0
        : Math.max(0, Math.round((b.startMs - a.endMs) / 60_000));

      const isRecurringInvolved = Boolean(a.isRecurring || b.isRecurring);
      const labelA = a.localRangeLabel || formatLocalRangeLabel(a.startMs, a.endMs, timeZone);
      const labelB = b.localRangeLabel || formatLocalRangeLabel(b.startMs, b.endMs, timeZone);

      conflicts.push({
        conflictId: `conf_${i}_${j}`,
        kind: isDirectOverlap ? 'overlap' : 'insufficient_buffer',
        eventA: {
          id: a.id,
          summary: a.summary,
          startIso: a.startIso,
          endIso: a.endIso,
          localRangeLabel: labelA,
          isRecurring: a.isRecurring,
        },
        eventB: {
          id: b.id,
          summary: b.summary,
          startIso: b.startIso,
          endIso: b.endIso,
          localRangeLabel: labelB,
          isRecurring: b.isRecurring,
        },
        overlapStartIso: formatIsoOffsetInTimeZone(overlapStartMs, timeZone),
        overlapEndIso: formatIsoOffsetInTimeZone(
          isDirectOverlap ? overlapEndMs : b.startMs,
          timeZone
        ),
        overlapMinutes,
        bufferMinutesRequired: safeBufferMin,
        gapMinutes,
        summary: isDirectOverlap
          ? `"${a.summary}" (${labelA}) overlaps with "${b.summary}" (${labelB}) by ${overlapMinutes} min.`
          : `"${a.summary}" ends only ${gapMinutes} min before "${b.summary}" (requires ${safeBufferMin} min buffer).`,
        isRecurringInvolved,
      });
    }
  }

  return conflicts;
}

export function isIntervalWithinWorkingHours(
  startMs: number,
  endMs: number,
  prefs: Pick<
    CalendarSchedulePreferences,
    'timeZone' | 'workingHoursStart' | 'workingHoursEnd' | 'workingDays'
  >
): { ok: boolean; reason?: string } {
  if (endMs <= startMs) {
    return { ok: false, reason: 'End time must be after start time.' };
  }
  const sp = getZonedDateParts(startMs, prefs.timeZone);
  const ep = getZonedDateParts(endMs, prefs.timeZone);

  if (!prefs.workingDays.includes(sp.weekday)) {
    return {
      ok: false,
      reason: `${WEEKDAY_SHORT[sp.weekday]} is outside your configured working days (${formatWorkingDaysLabel(prefs.workingDays)}).`,
    };
  }
  if (
    sp.year !== ep.year ||
    sp.month !== ep.month ||
    sp.day !== ep.day
  ) {
    return {
      ok: false,
      reason: 'Meeting spans across midnight outside a single workday window.',
    };
  }

  const startParsed = parseTimeHHMM(prefs.workingHoursStart, '09:00');
  const endParsed = parseTimeHHMM(prefs.workingHoursEnd, '17:00');
  const sMin = sp.hour * 60 + sp.minute;
  const eMin = ep.hour * 60 + ep.minute;

  if (sMin < startParsed.totalMinutes || eMin > endParsed.totalMinutes) {
    return {
      ok: false,
      reason: `Outside working hours (${prefs.workingHoursStart}–${prefs.workingHoursEnd} ${prefs.timeZone}).`,
    };
  }

  return { ok: true };
}

interface MergedInterval {
  startMs: number;
  endMs: number;
}

function mergeBusyIntervalsWithBuffer(params: {
  events: CalendarEventRecord[];
  busyBlocks: CalendarBusyBlock[];
  bufferMinutes: number;
  excludeEventId?: string;
}): MergedInterval[] {
  const bufferMs = Math.max(0, params.bufferMinutes) * 60_000;
  const intervals: MergedInterval[] = [];

  for (const ev of params.events) {
    if (!isBlockingEvent(ev)) continue;
    if (params.excludeEventId && ev.id === params.excludeEventId) continue;
    intervals.push({
      startMs: ev.startMs - bufferMs,
      endMs: ev.endMs + bufferMs,
    });
  }

  // Note: if excludeEventId is being rescheduled, skip FreeBusy blocks that exactly match that event's current span.
  const excludedEvent = params.excludeEventId
    ? params.events.find((e) => e.id === params.excludeEventId)
    : undefined;

  for (const block of params.busyBlocks) {
    if (
      excludedEvent &&
      Math.abs(block.startMs - excludedEvent.startMs) < 60_000 &&
      Math.abs(block.endMs - excludedEvent.endMs) < 60_000
    ) {
      continue;
    }
    intervals.push({
      startMs: block.startMs - bufferMs,
      endMs: block.endMs + bufferMs,
    });
  }

  if (intervals.length === 0) return [];
  intervals.sort((a, b) => a.startMs - b.startMs);
  const merged: MergedInterval[] = [{ ...intervals[0] }];
  for (let i = 1; i < intervals.length; i += 1) {
    const curr = intervals[i];
    const last = merged[merged.length - 1];
    if (curr.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, curr.endMs);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

export function suggestAvailableTimeSlots(params: {
  events: CalendarEventRecord[];
  busyBlocks?: CalendarBusyBlock[];
  prefs: CalendarSchedulePreferences;
  windowStartMs: number;
  windowEndMs: number;
  durationMinutes?: number;
  maxSlots?: number;
  excludeEventId?: string;
  spreadAcrossWindow?: boolean;
}): CalendarAvailableSlot[] {
  const durationMinutes = Math.max(
    5,
    params.durationMinutes ?? params.prefs.durationMinutes
  );
  const durationMs = durationMinutes * 60_000;
  const maxSlots = Math.max(1, params.maxSlots ?? 6);
  const collectCap = params.spreadAcrossWindow
    ? Math.max(maxSlots * 8, 24)
    : maxSlots;
  const timeZone = normalizeTimeZone(params.prefs.timeZone);
  const workStart = parseTimeHHMM(params.prefs.workingHoursStart, '09:00');
  const workEnd = parseTimeHHMM(params.prefs.workingHoursEnd, '17:00');

  const mergedBusy = mergeBusyIntervalsWithBuffer({
    events: params.events,
    busyBlocks: params.busyBlocks ?? [],
    bufferMinutes: params.prefs.bufferMinutes,
    excludeEventId: params.excludeEventId,
  });

  // Round start up cleanly to next 15-minute boundary
  const roundedWindowStartMs =
    Math.ceil(params.windowStartMs / (15 * 60_000)) * (15 * 60_000);
  const stepMs = 30 * 60_000;

  const totalSpanDays = Math.min(
    60,
    Math.max(
      14,
      Math.ceil((params.windowEndMs - roundedWindowStartMs) / 86_400_000) + 2
    )
  );

  const slots: CalendarAvailableSlot[] = [];
  const startParts = getZonedDateParts(roundedWindowStartMs, timeZone);

  for (
    let dayOffset = 0;
    dayOffset < totalSpanDays && slots.length < collectCap;
    dayOffset += 1
  ) {
    // Advance UTC noon safely to step local calendar dates without DST skip
    const probeMs =
      Date.UTC(startParts.year, startParts.month - 1, startParts.day, 12, 0, 0) +
      dayOffset * 24 * 60 * 60_000;
    const dayParts = getZonedDateParts(probeMs, timeZone);
    if (!params.prefs.workingDays.includes(dayParts.weekday)) {
      continue;
    }

    const workWindowStartMs = zonedWallTimeToEpochMs(
      {
        year: dayParts.year,
        month: dayParts.month,
        day: dayParts.day,
        hour: workStart.hour,
        minute: workStart.minute,
        second: 0,
      },
      timeZone
    );
    const workWindowEndMs = zonedWallTimeToEpochMs(
      {
        year: dayParts.year,
        month: dayParts.month,
        day: dayParts.day,
        hour: workEnd.hour,
        minute: workEnd.minute,
        second: 0,
      },
      timeZone
    );

    const dayStart = Math.max(roundedWindowStartMs, workWindowStartMs);
    const dayEnd = Math.min(params.windowEndMs, workWindowEndMs);
    if (dayEnd - dayStart < durationMs) continue;

    // Collect free sub-intervals inside [dayStart, dayEnd]
    const freeRanges: MergedInterval[] = [];
    let cursor = dayStart;
    for (const busy of mergedBusy) {
      if (busy.endMs <= cursor) continue;
      if (busy.startMs >= dayEnd) break;
      if (busy.startMs > cursor) {
        freeRanges.push({
          startMs: cursor,
          endMs: Math.min(busy.startMs, dayEnd),
        });
      }
      cursor = Math.max(cursor, busy.endMs);
      if (cursor >= dayEnd) break;
    }
    if (cursor < dayEnd) {
      freeRanges.push({ startMs: cursor, endMs: dayEnd });
    }

    for (const range of freeRanges) {
      if (range.endMs - range.startMs < durationMs) continue;
      let candidateStart = range.startMs;
      // Align cleanly to 15-minute boundary
      const rem = candidateStart % (15 * 60_000);
      if (rem !== 0) {
        candidateStart += 15 * 60_000 - rem;
      }
      while (
        candidateStart + durationMs <= range.endMs &&
        slots.length < collectCap
      ) {
        const candidateEnd = candidateStart + durationMs;
        const dayLabel = new Intl.DateTimeFormat('en-US', {
          timeZone,
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        }).format(new Date(candidateStart));

        slots.push({
          slotId: `slot_${slots.length + 1}_${Math.floor(candidateStart / 60_000)}`,
          startIso: formatIsoOffsetInTimeZone(candidateStart, timeZone),
          endIso: formatIsoOffsetInTimeZone(candidateEnd, timeZone),
          startMs: candidateStart,
          endMs: candidateEnd,
          localLabel: formatLocalRangeLabel(candidateStart, candidateEnd, timeZone),
          dayLabel,
          durationMinutes,
          score: Math.max(50, 100 - slots.length * 3),
          reason: `Free in calendar & FreeBusy, within working hours (${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd} ${timeZone}), with ${params.prefs.bufferMinutes}m buffer.`,
        });
        candidateStart += stepMs;
      }
      if (slots.length >= collectCap) break;
    }
  }

  if (!params.spreadAcrossWindow || slots.length <= maxSlots) {
    return slots.slice(0, maxSlots);
  }

  // Spread across distinct local days / periods so user gets varied options
  const picked: CalendarAvailableSlot[] = [];
  const usedIds = new Set<string>();
  const byDay = new Map<string, CalendarAvailableSlot[]>();
  for (const s of slots) {
    const key = s.dayLabel;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key)!.push(s);
  }

  const dayEntries = Array.from(byDay.values());
  if (dayEntries.length >= maxSlots) {
    for (let i = 0; i < dayEntries.length && picked.length < maxSlots; i += 1) {
      const choice = dayEntries[i][0];
      if (choice && !usedIds.has(choice.slotId)) {
        usedIds.add(choice.slotId);
        picked.push(choice);
      }
    }
  } else if (dayEntries.length > 1) {
    // Round-robin across available days (morning/afternoon)
    let pass = 0;
    while (picked.length < maxSlots && pass < 8) {
      for (const dayList of dayEntries) {
        if (picked.length >= maxSlots) break;
        const idx = pass === 0 ? 0 : Math.min(dayList.length - 1, pass * 2);
        const cand = dayList[idx];
        if (cand && !usedIds.has(cand.slotId)) {
          usedIds.add(cand.slotId);
          picked.push(cand);
        }
      }
      pass += 1;
    }
  } else {
    // Single day: distribute evenly across the open slots (earliest, midpoint, later)
    const step = Math.max(1, Math.floor((slots.length - 1) / Math.max(1, maxSlots - 1)));
    for (let i = 0; i < slots.length && picked.length < maxSlots; i += step) {
      const cand = slots[i];
      if (cand && !usedIds.has(cand.slotId)) {
        usedIds.add(cand.slotId);
        picked.push(cand);
      }
    }
  }

  for (const s of slots) {
    if (picked.length >= maxSlots) break;
    if (!usedIds.has(s.slotId)) {
      usedIds.add(s.slotId);
      picked.push(s);
    }
  }

  return picked
    .sort((a, b) => a.startMs - b.startMs)
    .map((s, idx) => ({
      ...s,
      score: 100 - idx * 5,
    }));
}

export function checkAvailabilityForProposedWindow(params: {
  startMs: number;
  endMs: number;
  prefs: CalendarSchedulePreferences;
  events: CalendarEventRecord[];
  busyBlocks?: CalendarBusyBlock[];
  excludeEventId?: string;
  windowStartMs?: number;
  windowEndMs?: number;
}): CalendarAvailabilityReport & { alternativeSlots: CalendarAvailableSlot[] } {
  const timeZone = normalizeTimeZone(params.prefs.timeZone);
  const bufferMs = Math.max(0, params.prefs.bufferMinutes) * 60_000;
  const workingCheck = isIntervalWithinWorkingHours(
    params.startMs,
    params.endMs,
    params.prefs
  );

  const blockingEvents: CalendarAvailabilityReport['blockingEvents'] = [];
  let insufficientBuffer = false;

  for (const ev of params.events) {
    if (!isBlockingEvent(ev)) continue;
    if (params.excludeEventId && ev.id === params.excludeEventId) continue;

    const directOverlap =
      params.startMs < ev.endMs && params.endMs > ev.startMs;
    const bufferOverlap =
      !directOverlap &&
      bufferMs > 0 &&
      params.startMs < ev.endMs + bufferMs &&
      params.endMs > ev.startMs - bufferMs;

    if (directOverlap || bufferOverlap) {
      if (bufferOverlap) insufficientBuffer = true;
      blockingEvents.push({
        eventId: ev.id,
        summary: ev.summary,
        startIso: ev.startIso,
        endIso: ev.endIso,
        localRangeLabel:
          ev.localRangeLabel ||
          formatLocalRangeLabel(ev.startMs, ev.endMs, timeZone),
        reason: directOverlap
          ? `Overlaps directly with "${ev.summary}".`
          : `Violates ${params.prefs.bufferMinutes}m buffer around "${ev.summary}".`,
      });
    }
  }

  const excludedEv = params.excludeEventId
    ? params.events.find((e) => e.id === params.excludeEventId)
    : undefined;

  for (const block of params.busyBlocks ?? []) {
    if (
      excludedEv &&
      Math.abs(block.startMs - excludedEv.startMs) < 60_000 &&
      Math.abs(block.endMs - excludedEv.endMs) < 60_000
    ) {
      continue;
    }
    const directOverlap =
      params.startMs < block.endMs && params.endMs > block.startMs;
    const bufferOverlap =
      !directOverlap &&
      bufferMs > 0 &&
      params.startMs < block.endMs + bufferMs &&
      params.endMs > block.startMs - bufferMs;
    if (directOverlap || bufferOverlap) {
      if (bufferOverlap) insufficientBuffer = true;
      const alreadyListed = blockingEvents.some(
        (b) => Math.abs(Date.parse(b.startIso) - block.startMs) < 60_000
      );
      if (!alreadyListed) {
        blockingEvents.push({
          eventId: `freebusy_${block.startMs}`,
          summary: 'Calendar FreeBusy busy period',
          startIso: block.startIso,
          endIso: block.endIso,
          localRangeLabel: formatLocalRangeLabel(
            block.startMs,
            block.endMs,
            timeZone
          ),
          reason: directOverlap
            ? 'FreeBusy API reports this slot as busy.'
            : `FreeBusy busy block falls within your ${params.prefs.bufferMinutes}m buffer.`,
        });
      }
    }
  }

  const isProposedSlotAvailable =
    workingCheck.ok && blockingEvents.length === 0;

  const wStart = params.windowStartMs ?? Date.now();
  const wEnd =
    params.windowEndMs ??
    wStart + Math.max(24, params.prefs.lookaheadHours) * 60 * 60_000;
  const durationMinutes = Math.max(
    5,
    Math.round((params.endMs - params.startMs) / 60_000)
  );
  const alternativeSlots = suggestAvailableTimeSlots({
    events: params.events,
    busyBlocks: params.busyBlocks,
    prefs: params.prefs,
    windowStartMs: wStart,
    windowEndMs: wEnd,
    durationMinutes,
    maxSlots: 5,
    excludeEventId: params.excludeEventId,
  });

  const proposedLabel = formatLocalRangeLabel(
    params.startMs,
    params.endMs,
    timeZone
  );
  const summary = isProposedSlotAvailable
    ? `Available: ${proposedLabel} is free in FreeBusy & events, respects ${params.prefs.bufferMinutes}m buffers, and falls inside working hours.`
    : !workingCheck.ok
      ? `Unavailable (${workingCheck.reason}): ${proposedLabel}`
      : `Conflict detected for ${proposedLabel}: ${blockingEvents[0]?.reason ?? 'Calendar busy.'}`;

  return {
    timeZone,
    windowStartIso: formatIsoOffsetInTimeZone(wStart, timeZone),
    windowEndIso: formatIsoOffsetInTimeZone(wEnd, timeZone),
    checkedCalendars: [params.prefs.calendarId],
    busyBlocks: params.busyBlocks ?? [],
    isProposedSlotAvailable,
    proposedStartIso: formatIsoOffsetInTimeZone(params.startMs, timeZone),
    proposedEndIso: formatIsoOffsetInTimeZone(params.endMs, timeZone),
    blockingEvents,
    outsideWorkingHours: !workingCheck.ok,
    insufficientBuffer,
    summary,
    alternativeSlots,
  };
}

function parseAttendeesList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  }
  return [];
}

function parseProposedStartMs(
  raw: unknown,
  timeZone: string
): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const str = raw.trim();
  // Full ISO with offset or Z
  if (/(Z|[+-]\d{2}:\d{2})$/i.test(str)) {
    const ms = Date.parse(str);
    return Number.isFinite(ms) ? ms : null;
  }
  // Local YYYY-MM-DD HH:mm or YYYY-MM-DDTHH:mm in target timezone
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(
    str
  );
  if (localMatch) {
    return zonedWallTimeToEpochMs(
      {
        year: Number.parseInt(localMatch[1], 10),
        month: Number.parseInt(localMatch[2], 10),
        day: Number.parseInt(localMatch[3], 10),
        hour: Number.parseInt(localMatch[4], 10),
        minute: Number.parseInt(localMatch[5], 10),
        second: localMatch[6] ? Number.parseInt(localMatch[6], 10) : 0,
      },
      timeZone
    );
  }
  const fallback = Date.parse(str);
  return Number.isFinite(fallback) ? fallback : null;
}

function findMatchingTargetEvent(params: {
  events: CalendarEventRecord[];
  targetEventId?: string;
  targetEventQuery?: string;
  fallbackTitle?: string;
}): CalendarEventRecord | null {
  const { events } = params;
  if (events.length === 0) return null;

  if (params.targetEventId && params.targetEventId.trim()) {
    const exact = events.find((e) => e.id === params.targetEventId!.trim());
    if (exact) return exact;
  }

  const query = (params.targetEventQuery || params.fallbackTitle || '')
    .trim()
    .toLowerCase();
  if (query) {
    const tokens = query
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    const scored = events
      .map((ev) => {
        const hay = `${ev.summary} ${ev.location || ''} ${ev.description || ''} ${ev.attendees.map((a) => a.email).join(' ')}`.toLowerCase();
        if (ev.summary.toLowerCase() === query) return { ev, score: 100 };
        if (ev.summary.toLowerCase().includes(query)) return { ev, score: 60 };
        let hits = 0;
        for (const tok of tokens) {
          if (hay.includes(tok)) hits += 1;
        }
        return { ev, score: hits * 10 };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.ev.startMs - b.ev.startMs);

    if (scored.length > 0) {
      return scored[0].ev;
    }
  }

  return null;
}

const MONTH_NAME_TO_NUM: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const TZ_ABBREV_TO_IANA: Record<string, string> = {
  EST: 'America/New_York',
  EDT: 'America/New_York',
  ET: 'America/New_York',
  CST: 'America/Chicago',
  CDT: 'America/Chicago',
  CT: 'America/Chicago',
  MST: 'America/Denver',
  MDT: 'America/Denver',
  MT: 'America/Denver',
  PST: 'America/Los_Angeles',
  PDT: 'America/Los_Angeles',
  PT: 'America/Los_Angeles',
  UTC: 'UTC',
  GMT: 'Europe/London',
  BST: 'Europe/London',
  CET: 'Europe/Paris',
  CEST: 'Europe/Paris',
  IST: 'Asia/Kolkata',
  JST: 'Asia/Tokyo',
  AEST: 'Australia/Sydney',
  AEDT: 'Australia/Sydney',
};

export function extractEmailSenderInfo(fromHeader: string): {
  email: string;
  name?: string;
} {
  const trimmed = (fromHeader || '').trim();
  const angle = /^(.*)<([^>\s]+@[^>\s]+)>$/.exec(trimmed);
  if (angle) {
    const rawName = angle[1].replace(/["']/g, '').trim();
    return {
      email: angle[2].trim(),
      ...(rawName ? { name: rawName } : {}),
    };
  }
  const plain = /([^\s<>"']+@[^\s<>"']+)/.exec(trimmed);
  return {
    email: plain ? plain[1].trim() : trimmed,
  };
}

export function pickBestMeetingRequestEmail(
  messages: FetchedGmailItem[]
): FetchedGmailItem | null {
  if (!messages || messages.length === 0) return null;
  if (messages.length === 1) return messages[0];

  const scored = messages.map((msg) => {
    const text = `${msg.subject || ''} ${msg.bodyText || msg.snippet || ''}`.toLowerCase();
    const fromLower = (msg.from || '').toLowerCase();
    let score = 0;

    const strongMatches =
      text.match(
        /\b(meeting|schedule|reschedule|catch up|availability|available|free times?|calendar|appointment|book a time|set up a (?:call|meeting|sync|chat)|let's meet|lets meet|time slots?)\b/gi
      ) ?? [];
    score += strongMatches.length * 15;

    const secondaryMatches =
      text.match(
        /\b(call|sync|chat|zoom|google meet|teams|coffee|demo|interview|minutes?|min|hours?|tomorrow|next week|monday|tuesday|wednesday|thursday|friday|am|pm)\b/gi
      ) ?? [];
    score += Math.min(30, secondaryMatches.length * 4);

    if (/\?/.test(text)) score += 5;
    if (/(no-?reply|noreply|mailer-daemon|newsletter|notifications?@|digest@)/i.test(fromLower)) {
      score -= 40;
    }

    return { msg, score };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score || b.msg.internalDateMs - a.msg.internalDateMs
  );
  return scored[0]?.msg ?? messages[0];
}

export function parseRequestedDurationMinutes(
  text: string,
  defaultDurationMinutes: number
): {
  durationMinutes: number;
  durationSource: 'extracted' | 'default_preference';
} {
  const safeDefault = clampInt(defaultDurationMinutes, 30, 10, 480);
  const src = (text || '').toLowerCase();

  if (/\bquarter(?:\s+of\s+an)?\s+hour\b/i.test(src)) {
    return { durationMinutes: 15, durationSource: 'extracted' };
  }
  if (/\bhalf\s+(?:an\s+)?hour\b/i.test(src)) {
    return { durationMinutes: 30, durationSource: 'extracted' };
  }
  if (/\b(?:an|one)\s+hour\s*(?:and\s*(?:a\s*)?half|30\s*min)/i.test(src)) {
    return { durationMinutes: 90, durationSource: 'extracted' };
  }
  if (/\btwo\s+hours?\b/i.test(src)) {
    return { durationMinutes: 120, durationSource: 'extracted' };
  }
  if (/\b(?:an|one)\s+hour\b/i.test(src)) {
    return { durationMinutes: 60, durationSource: 'extracted' };
  }

  const minMatch = /\b(\d{1,3})\s*[-]?\s*(?:min|mins|minute|minutes)\b/i.exec(src);
  if (minMatch) {
    const mins = Number.parseInt(minMatch[1], 10);
    if (mins >= 5 && mins <= 480) {
      return { durationMinutes: mins, durationSource: 'extracted' };
    }
  }

  const hrMatch = /\b(\d+(?:\.\d+)?)\s*[-]?\s*(?:hr|hrs|hour|hours)\b/i.exec(src);
  if (hrMatch) {
    const hrs = Number.parseFloat(hrMatch[1]);
    const mins = Math.round(hrs * 60);
    if (mins >= 10 && mins <= 480) {
      return { durationMinutes: mins, durationSource: 'extracted' };
    }
  }

  return {
    durationMinutes: safeDefault,
    durationSource: 'default_preference',
  };
}

function dayBoundsInTimeZone(
  year: number,
  month: number,
  day: number,
  timeZone: string
): { startMs: number; endMs: number } {
  const startMs = zonedWallTimeToEpochMs(
    { year, month, day, hour: 0, minute: 0, second: 0 },
    timeZone
  );
  const endMs = zonedWallTimeToEpochMs(
    { year, month, day, hour: 23, minute: 59, second: 59 },
    timeZone
  );
  return { startMs, endMs };
}

function addLocalDaysParts(
  parts: Pick<ZonedDateParts, 'year' | 'month' | 'day'>,
  deltaDays: number,
  timeZone: string
): ZonedDateParts {
  const noonUtc =
    Date.UTC(parts.year, parts.month - 1, parts.day, 12, 0, 0) +
    deltaDays * 86_400_000;
  return getZonedDateParts(noonUtc, timeZone);
}

function resolveCalendarDateWithRollForward(params: {
  month: number;
  day: number;
  explicitYear?: number;
  nowParts: ZonedDateParts;
}): { year: number; month: number; day: number; isInPast: boolean } {
  const month = Math.max(1, Math.min(12, params.month));
  const day = Math.max(1, Math.min(31, params.day));
  let year = params.explicitYear ?? params.nowParts.year;

  const cmp = (y: number) =>
    y * 10000 + month * 100 + day -
    (params.nowParts.year * 10000 + params.nowParts.month * 100 + params.nowParts.day);

  if (!params.explicitYear && cmp(year) < -2) {
    // Only roll forward if month looks like early next year when currently Nov/Dec
    if (params.nowParts.month >= 11 && month <= 3) {
      year += 1;
    }
  }

  const isInPast = cmp(year) < 0;
  return { year, month, day, isInPast };
}

export function parseEmailSchedulingHeuristic(params: {
  email: FetchedGmailItem;
  prefs: CalendarSchedulePreferences;
  nowMs?: number;
}): EmailSchedulingRequestDetails {
  const nowMs = params.nowMs ?? Date.now();
  const timeZone = normalizeTimeZone(params.prefs.timeZone);
  const nowParts = getZonedDateParts(nowMs, timeZone);
  const sender = extractEmailSenderInfo(params.email.replyTo || params.email.from);
  const subject = (params.email.subject || '').trim();
  const body = (params.email.bodyText || params.email.snippet || '').trim();
  const combined = `${subject}\n${body}`;

  const isMeetingRequest =
    /\b(meet|meeting|schedule|reschedule|book|call|sync|chat|coffee|demo|appointment|catch up|available|availability|slot|calendar|invite|zoom|google meet|times)\b/i.test(
      combined
    );

  const durationInfo = parseRequestedDurationMinutes(
    combined,
    params.prefs.durationMinutes
  );

  // Detect timezone mention in email
  let senderTimeZoneMention: string | undefined;
  let senderIanaTz = timeZone;
  const ianaMatch = /\b([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)\b/.exec(combined);
  if (ianaMatch && isValidIanaTimeZone(ianaMatch[1])) {
    senderTimeZoneMention = ianaMatch[1];
    senderIanaTz = ianaMatch[1];
  } else {
    const abbrMatch = /\b(EST|EDT|ET|CST|CDT|CT|MST|MDT|MT|PST|PDT|PT|UTC|GMT|BST|CET|CEST|IST|JST|AEST|AEDT)\b/.exec(
      combined
    );
    if (abbrMatch && TZ_ABBREV_TO_IANA[abbrMatch[1]]) {
      senderTimeZoneMention = abbrMatch[1];
      senderIanaTz = TZ_ABBREV_TO_IANA[abbrMatch[1]];
    }
  }

  const baseTitle = subject
    ? subject.replace(/^(re|fwd?)\s*:\s*/gi, '').trim()
    : '';
  const requestedTitle = baseTitle
    ? (sender.name && !baseTitle.toLowerCase().includes(sender.name.toLowerCase())
        ? `${baseTitle} (${sender.name})`
        : baseTitle
      ).slice(0, 120)
    : `Meeting with ${sender.name || sender.email}`;

  // 1. Check for ambiguous numeric dates (e.g. 05/06 or 4-5)
  const numericSlashMatch = /\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/.exec(
    combined
  );
  if (numericSlashMatch) {
    const first = Number.parseInt(numericSlashMatch[1], 10);
    const second = Number.parseInt(numericSlashMatch[2], 10);
    if (first >= 1 && first <= 12 && second >= 1 && second <= 12 && first !== second) {
      return {
        messageId: params.email.id,
        threadId: params.email.threadId,
        from: params.email.from,
        senderEmail: sender.email,
        ...(sender.name ? { senderName: sender.name } : {}),
        subject,
        snippet: params.email.snippet,
        isMeetingRequest,
        requestedTitle,
        requestedDateText: numericSlashMatch[0],
        requestedDurationMinutes: durationInfo.durationMinutes,
        durationSource: durationInfo.durationSource,
        ...(senderTimeZoneMention ? { senderTimeZoneMention } : {}),
        isDateAmbiguous: true,
        ambiguityReason: `The date "${numericSlashMatch[0]}" can be read as either MM/DD or DD/MM.`,
        clarificationQuestion: `Could you confirm whether "${numericSlashMatch[0]}" refers to month/day or day/month before I propose times?`,
        confidence: 'low',
        extractedVia: 'deterministic_parser',
      };
    }
  }

  // 2. Check for contradictory / vague distant phrases
  const hasMultipleConflictingCues =
    /\b(?:tomorrow|today|this\s+week)\b.*\bor\b.*\bnext\s+month\b/i.test(
      combined
    ) ||
    /\b(?:early|mid|late|sometime)\s+(?:next\s+month|january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(
      combined
    ) ||
    /\b(?:sometime\s+soon|in\s+a\s+few\s+weeks|after\s+the\s+holidays|one\s+of\s+these\s+days|whenever\s+works|tbd|date\s+to\s+be\s+confirmed)\b/i.test(
      combined
    );

  if (hasMultipleConflictingCues) {
    const matchedPhrase =
      combined.match(
        /\b(?:(?:tomorrow|today|this\s+week).*?\bor\b.*?next\s+month|(?:early|mid|late|sometime)\s+(?:next\s+month|january|february|march|april|may|june|july|august|september|october|november|december)|sometime\s+soon|in\s+a\s+few\s+weeks|after\s+the\s+holidays|one\s+of\s+these\s+days|whenever\s+works|tbd)\b/i
      )?.[0] || 'unspecified future window';

    return {
      messageId: params.email.id,
      threadId: params.email.threadId,
      from: params.email.from,
      senderEmail: sender.email,
      ...(sender.name ? { senderName: sender.name } : {}),
      subject,
      snippet: params.email.snippet,
      isMeetingRequest,
      requestedTitle,
      requestedDateText: matchedPhrase,
      requestedDurationMinutes: durationInfo.durationMinutes,
      durationSource: durationInfo.durationSource,
      ...(senderTimeZoneMention ? { senderTimeZoneMention } : {}),
      isDateAmbiguous: true,
      ambiguityReason: `The requested timing ("${matchedPhrase}") is too broad or conflicting to narrow down specific meeting days.`,
      clarificationQuestion: `Which specific date or week range would you like to check for "${requestedTitle}"?`,
      confidence: 'low',
      extractedVia: 'deterministic_parser',
    };
  }

  // 3. Explicit ISO date or date range (YYYY-MM-DD [to YYYY-MM-DD])
  const isoRangeMatch =
    /\b(\d{4})-(\d{2})-(\d{2})\b(?:\s*(?:to|through|until|–|-|and)\s*\b(\d{4})-(\d{2})-(\d{2})\b)?/i.exec(
      combined
    );

  // 4. Named month date or range (Dec 16 - Dec 18 / December 16, 2026 / between Dec 16 and 18 / 16 Dec)
  const monthPat =
    '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  const namedMonthRangeRe = new RegExp(
    `(?:between\\s+)?\\b${monthPat}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?(?:\\s*(?:to|through|until|–|-|and)\\s*(?:${monthPat}\\.?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?)?\\b`,
    'i'
  );
  const namedMonthMatch = namedMonthRangeRe.exec(combined);

  const dayFirstMonthRe = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${monthPat}\\.?(?:,?\\s*(\\d{4}))?\\b`,
    'i'
  );
  const dayFirstMatch = !namedMonthMatch ? dayFirstMonthRe.exec(combined) : null;

  let rangeStartParts: ZonedDateParts | null = null;
  let rangeEndParts: ZonedDateParts | null = null;
  let requestedDateText: string | undefined;
  let hasPastDateError = false;

  if (isoRangeMatch) {
    requestedDateText = isoRangeMatch[0];
    const y1 = Number.parseInt(isoRangeMatch[1], 10);
    const m1 = Number.parseInt(isoRangeMatch[2], 10);
    const d1 = Number.parseInt(isoRangeMatch[3], 10);
    const ms1 = zonedWallTimeToEpochMs(
      { year: y1, month: m1, day: d1, hour: 12, minute: 0 },
      timeZone
    );
    rangeStartParts = getZonedDateParts(ms1, timeZone);

    if (isoRangeMatch[4]) {
      const y2 = Number.parseInt(isoRangeMatch[4], 10);
      const m2 = Number.parseInt(isoRangeMatch[5], 10);
      const d2 = Number.parseInt(isoRangeMatch[6], 10);
      const ms2 = zonedWallTimeToEpochMs(
        { year: y2, month: m2, day: d2, hour: 12, minute: 0 },
        timeZone
      );
      rangeEndParts = getZonedDateParts(ms2, timeZone);
    } else {
      rangeEndParts = rangeStartParts;
    }

    const endMsCheck = dayBoundsInTimeZone(
      rangeEndParts.year,
      rangeEndParts.month,
      rangeEndParts.day,
      timeZone
    ).endMs;
    if (endMsCheck < nowMs) hasPastDateError = true;
  } else if (namedMonthMatch) {
    requestedDateText = namedMonthMatch[0];
    const m1 = MONTH_NAME_TO_NUM[namedMonthMatch[1].toLowerCase()] ?? nowParts.month;
    const d1 = Number.parseInt(namedMonthMatch[2], 10);
    const y1 = namedMonthMatch[3] ? Number.parseInt(namedMonthMatch[3], 10) : undefined;
    const res1 = resolveCalendarDateWithRollForward({
      month: m1,
      day: d1,
      explicitYear: y1,
      nowParts,
    });
    rangeStartParts = getZonedDateParts(
      zonedWallTimeToEpochMs(
        { year: res1.year, month: res1.month, day: res1.day, hour: 12, minute: 0 },
        timeZone
      ),
      timeZone
    );

    if (namedMonthMatch[5]) {
      const m2 = namedMonthMatch[4]
        ? MONTH_NAME_TO_NUM[namedMonthMatch[4].toLowerCase()] ?? res1.month
        : res1.month;
      const d2 = Number.parseInt(namedMonthMatch[5], 10);
      const y2 = namedMonthMatch[6]
        ? Number.parseInt(namedMonthMatch[6], 10)
        : res1.year;
      const res2 = resolveCalendarDateWithRollForward({
        month: m2,
        day: d2,
        explicitYear: y2,
        nowParts,
      });
      rangeEndParts = getZonedDateParts(
        zonedWallTimeToEpochMs(
          { year: res2.year, month: res2.month, day: res2.day, hour: 12, minute: 0 },
          timeZone
        ),
        timeZone
      );
      if (res2.isInPast) hasPastDateError = true;
    } else {
      rangeEndParts = rangeStartParts;
      if (res1.isInPast) hasPastDateError = true;
    }
  } else if (dayFirstMatch) {
    requestedDateText = dayFirstMatch[0];
    const d1 = Number.parseInt(dayFirstMatch[1], 10);
    const m1 = MONTH_NAME_TO_NUM[dayFirstMatch[2].toLowerCase()] ?? nowParts.month;
    const y1 = dayFirstMatch[3] ? Number.parseInt(dayFirstMatch[3], 10) : undefined;
    const res1 = resolveCalendarDateWithRollForward({
      month: m1,
      day: d1,
      explicitYear: y1,
      nowParts,
    });
    rangeStartParts = getZonedDateParts(
      zonedWallTimeToEpochMs(
        { year: res1.year, month: res1.month, day: res1.day, hour: 12, minute: 0 },
        timeZone
      ),
      timeZone
    );
    rangeEndParts = rangeStartParts;
    if (res1.isInPast) hasPastDateError = true;
  }

  if (hasPastDateError && requestedDateText) {
    return {
      messageId: params.email.id,
      threadId: params.email.threadId,
      from: params.email.from,
      senderEmail: sender.email,
      ...(sender.name ? { senderName: sender.name } : {}),
      subject,
      snippet: params.email.snippet,
      isMeetingRequest,
      requestedTitle,
      requestedDateText,
      requestedDurationMinutes: durationInfo.durationMinutes,
      durationSource: durationInfo.durationSource,
      ...(senderTimeZoneMention ? { senderTimeZoneMention } : {}),
      isDateAmbiguous: true,
      ambiguityReason: `The referenced date "${requestedDateText}" appears to be in the past relative to ${nowParts.year}-${String(nowParts.month).padStart(2, '0')}-${String(nowParts.day).padStart(2, '0')}.`,
      clarificationQuestion: `"${requestedDateText}" appears to have already passed. Which upcoming date or date range should I schedule instead?`,
      confidence: 'low',
      extractedVia: 'deterministic_parser',
    };
  }

  // 5. Relative phrases (today, tomorrow, next week, early/late next week, this/next <weekday>)
  if (!rangeStartParts) {
    if (/\bday after tomorrow\b/i.test(combined)) {
      requestedDateText = 'day after tomorrow';
      rangeStartParts = addLocalDaysParts(nowParts, 2, timeZone);
      rangeEndParts = rangeStartParts;
    } else if (/\btomorrow\b/i.test(combined)) {
      requestedDateText = 'tomorrow';
      rangeStartParts = addLocalDaysParts(nowParts, 1, timeZone);
      rangeEndParts = rangeStartParts;
    } else if (/\btoday\b/i.test(combined)) {
      requestedDateText = 'today';
      rangeStartParts = nowParts;
      rangeEndParts = nowParts;
    } else if (/\bearly\s+next\s+week\b/i.test(combined)) {
      requestedDateText = 'early next week';
      const daysUntilMon = ((8 - nowParts.weekday) % 7) || 7;
      rangeStartParts = addLocalDaysParts(nowParts, daysUntilMon, timeZone);
      rangeEndParts = addLocalDaysParts(nowParts, daysUntilMon + 2, timeZone);
    } else if (/\b(?:late|end\s+of)\s+next\s+week\b/i.test(combined)) {
      requestedDateText = 'late next week';
      const daysUntilMon = ((8 - nowParts.weekday) % 7) || 7;
      rangeStartParts = addLocalDaysParts(nowParts, daysUntilMon + 3, timeZone);
      rangeEndParts = addLocalDaysParts(nowParts, daysUntilMon + 4, timeZone);
    } else if (/\bnext\s+week\b/i.test(combined)) {
      requestedDateText = 'next week';
      const daysUntilMon = ((8 - nowParts.weekday) % 7) || 7;
      rangeStartParts = addLocalDaysParts(nowParts, daysUntilMon, timeZone);
      rangeEndParts = addLocalDaysParts(nowParts, daysUntilMon + 6, timeZone);
    } else if (/\bthis\s+week\b/i.test(combined)) {
      requestedDateText = 'this week';
      const daysToSun = 7 - (nowParts.weekday === 0 ? 7 : nowParts.weekday);
      rangeStartParts = nowParts;
      rangeEndParts = addLocalDaysParts(nowParts, Math.max(1, daysToSun), timeZone);
    } else {
      const weekdayMatch =
        /\b(this|next|on|for)?\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thurs|fri)\b/i.exec(
          combined
        );
      if (weekdayMatch) {
        const qual = (weekdayMatch[1] || '').toLowerCase();
        const wd = WEEKDAY_NAME_TO_NUM[weekdayMatch[2].toLowerCase()];
        if (wd !== undefined) {
          requestedDateText = weekdayMatch[0].trim();
          let delta = (wd - nowParts.weekday + 7) % 7;
          if (delta === 0) delta = 7;
          if (qual === 'next') {
            const daysUntilNextMon = ((8 - nowParts.weekday) % 7) || 7;
            const offsetInNextWeek = wd === 0 ? 6 : wd - 1;
            delta = daysUntilNextMon + offsetInNextWeek;
          }
          rangeStartParts = addLocalDaysParts(nowParts, delta, timeZone);
          rangeEndParts = rangeStartParts;
        }
      }
    }
  }

  // 6. Check if a clock time was provided
  const timeMatch = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b([01]?\d|2[0-3]):([0-5]\d)\b/i.exec(
    combined
  );
  let parsedClock: { hour: number; minute: number } | null = null;
  if (timeMatch) {
    if (timeMatch[3]) {
      let h = Number.parseInt(timeMatch[1], 10);
      const m = timeMatch[2] ? Number.parseInt(timeMatch[2], 10) : 0;
      const mer = timeMatch[3].toLowerCase();
      if (mer === 'pm' && h < 12) h += 12;
      if (mer === 'am' && h === 12) h = 0;
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        parsedClock = { hour: h, minute: m };
      }
    } else if (timeMatch[4]) {
      parsedClock = {
        hour: Number.parseInt(timeMatch[4], 10),
        minute: Number.parseInt(timeMatch[5], 10),
      };
    }
  }

  // Time without ANY date or weekday (and not an open availability request) -> ambiguous!
  const asksGeneralAvailability =
    /\b(when\s+are\s+you\s+(?:free|available)|your\s+availability|send\s+(?:me\s+)?(?:some|three|3|\d+)\s+(?:times?|options?|slots?)|suggest\s+(?:three|3|\d+|some)?\s*(?:available\s+)?times?|let\s+me\s+know\s+when)\b/i.test(
      combined
    );

  if (!rangeStartParts && parsedClock && !asksGeneralAvailability) {
    const rawTimeStr = timeMatch?.[0] || 'a time';
    return {
      messageId: params.email.id,
      threadId: params.email.threadId,
      from: params.email.from,
      senderEmail: sender.email,
      ...(sender.name ? { senderName: sender.name } : {}),
      subject,
      snippet: params.email.snippet,
      isMeetingRequest,
      requestedTitle,
      requestedDateText: rawTimeStr,
      requestedDurationMinutes: durationInfo.durationMinutes,
      durationSource: durationInfo.durationSource,
      ...(senderTimeZoneMention ? { senderTimeZoneMention } : {}),
      isDateAmbiguous: true,
      ambiguityReason: `The sender requested "${rawTimeStr}" without specifying which day or date range.`,
      clarificationQuestion: `Which day or date range should I check around ${rawTimeStr}?`,
      confidence: 'low',
      extractedVia: 'deterministic_parser',
    };
  }

  let rangeStartIso: string | undefined;
  let rangeEndIso: string | undefined;
  let proposedStartIso: string | undefined;

  if (rangeStartParts && rangeEndParts) {
    const startBounds = dayBoundsInTimeZone(
      rangeStartParts.year,
      rangeStartParts.month,
      rangeStartParts.day,
      timeZone
    );
    const endBounds = dayBoundsInTimeZone(
      rangeEndParts.year,
      rangeEndParts.month,
      rangeEndParts.day,
      timeZone
    );
    rangeStartIso = formatIsoOffsetInTimeZone(
      Math.max(nowMs, startBounds.startMs),
      timeZone
    );
    rangeEndIso = formatIsoOffsetInTimeZone(endBounds.endMs, timeZone);

    if (
      parsedClock &&
      rangeStartParts.year === rangeEndParts.year &&
      rangeStartParts.month === rangeEndParts.month &&
      rangeStartParts.day === rangeEndParts.day
    ) {
      const exactMs = zonedWallTimeToEpochMs(
        {
          year: rangeStartParts.year,
          month: rangeStartParts.month,
          day: rangeStartParts.day,
          hour: parsedClock.hour,
          minute: parsedClock.minute,
          second: 0,
        },
        senderIanaTz
      );
      if (exactMs > nowMs) {
        proposedStartIso = formatIsoOffsetInTimeZone(exactMs, timeZone);
      }
    }
  }

  return {
    messageId: params.email.id,
    threadId: params.email.threadId,
    from: params.email.from,
    senderEmail: sender.email,
    ...(sender.name ? { senderName: sender.name } : {}),
    subject,
    snippet: params.email.snippet,
    isMeetingRequest,
    requestedTitle,
    ...(requestedDateText ? { requestedDateText } : {}),
    ...(rangeStartIso ? { rangeStartIso } : {}),
    ...(rangeEndIso ? { rangeEndIso } : {}),
    ...(proposedStartIso ? { proposedStartIso } : {}),
    requestedDurationMinutes: durationInfo.durationMinutes,
    durationSource: durationInfo.durationSource,
    ...(senderTimeZoneMention ? { senderTimeZoneMention } : {}),
    isDateAmbiguous: false,
    confidence: rangeStartIso ? 'high' : 'medium',
    extractedVia: 'deterministic_parser',
  };
}

export async function analyzeEmailMeetingRequest(params: {
  email: FetchedGmailItem;
  prefs: CalendarSchedulePreferences;
  nowMs?: number;
  useAi?: boolean;
}): Promise<EmailSchedulingRequestDetails> {
  const nowMs = params.nowMs ?? Date.now();
  const heuristic = parseEmailSchedulingHeuristic({
    email: params.email,
    prefs: params.prefs,
    nowMs,
  });

  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (
    params.useAi === false ||
    !apiKey ||
    apiKey === 'MY_GEMINI_API_KEY'
  ) {
    return heuristic;
  }

  try {
    const timeZone = normalizeTimeZone(params.prefs.timeZone);
    const nowIso = formatIsoOffsetInTimeZone(nowMs, timeZone);
    const prompt = [
      'Analyze an incoming Gmail meeting request and return strict JSON.',
      `Current reference datetime in user's local timezone: ${nowIso} (${timeZone})`,
      `User working hours: ${params.prefs.workingHoursStart}-${params.prefs.workingHoursEnd} (${formatWorkingDaysLabel(params.prefs.workingDays)})`,
      `User default meeting duration: ${params.prefs.durationMinutes} minutes`,
      'Return ONLY JSON with keys:',
      '- isMeetingRequest (boolean)',
      '- requestedTitle (string, concise meeting subject)',
      '- requestedDateText (string or null: exact phrase from email if any)',
      '- rangeStartIso (RFC3339 string with offset in user local timezone if specific day or date range was requested, otherwise null)',
      '- rangeEndIso (RFC3339 string with offset in user local timezone if specific day or date range was requested, otherwise null)',
      '- proposedStartIso (RFC3339 string with offset if a specific clock time AND day were requested, otherwise null)',
      '- requestedDurationMinutes (integer minutes if specified in email, or null to use default)',
      '- senderTimeZoneMention (string or null, e.g. "EST", "America/New_York")',
      '- isDateAmbiguous (boolean: true ONLY if date is vague/incomplete/conflicting like "sometime next month", "05/06", "at 2pm" with no day, or conflicting days; false if open availability request like "when are you free?" or explicit date/range)',
      '- ambiguityReason (string or null)',
      '- clarificationQuestion (string or null)',
      `From: ${params.email.from}`,
      `Subject: ${params.email.subject}`,
      `Body: ${(params.email.bodyText || params.email.snippet || '').slice(0, 1800)}`,
    ].join('\n');

    const { response } = await generateContentWithFallback(
      {
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
      },
      {
        callerContext: 'execution',
        totalBudgetMs: 12_000,
      }
    );

    const rawText = response.text?.trim();
    if (!rawText) return heuristic;
    const parsed = JSON.parse(rawText) as {
      isMeetingRequest?: unknown;
      requestedTitle?: unknown;
      requestedDateText?: unknown;
      rangeStartIso?: unknown;
      rangeEndIso?: unknown;
      proposedStartIso?: unknown;
      requestedDurationMinutes?: unknown;
      senderTimeZoneMention?: unknown;
      isDateAmbiguous?: unknown;
      ambiguityReason?: unknown;
      clarificationQuestion?: unknown;
    };

    const aiDurationRaw =
      typeof parsed.requestedDurationMinutes === 'number' &&
      Number.isFinite(parsed.requestedDurationMinutes) &&
      parsed.requestedDurationMinutes >= 5 &&
      parsed.requestedDurationMinutes <= 480
        ? Math.round(parsed.requestedDurationMinutes)
        : null;

    const parseSafeIso = (val: unknown): string | undefined => {
      if (typeof val !== 'string' || !val.trim()) return undefined;
      const ms = parseProposedStartMs(val.trim(), timeZone);
      if (!ms || ms < nowMs - 86_400_000) return undefined;
      return formatIsoOffsetInTimeZone(ms, timeZone);
    };

    const aiRangeStart = parseSafeIso(parsed.rangeStartIso);
    const aiRangeEnd = parseSafeIso(parsed.rangeEndIso);
    const aiProposed = parseSafeIso(parsed.proposedStartIso);
    const aiAmbiguous = parsed.isDateAmbiguous === true;
    const isDateAmbiguous = heuristic.isDateAmbiguous || aiAmbiguous;

    const finalDuration =
      heuristic.durationSource === 'extracted'
        ? heuristic.requestedDurationMinutes
        : aiDurationRaw ?? heuristic.requestedDurationMinutes;
    const finalDurationSource: EmailSchedulingRequestDetails['durationSource'] =
      heuristic.durationSource === 'extracted' || aiDurationRaw !== null
        ? 'extracted'
        : 'default_preference';

    return {
      ...heuristic,
      isMeetingRequest:
        typeof parsed.isMeetingRequest === 'boolean'
          ? parsed.isMeetingRequest || heuristic.isMeetingRequest
          : heuristic.isMeetingRequest,
      requestedTitle:
        typeof parsed.requestedTitle === 'string' && parsed.requestedTitle.trim()
          ? parsed.requestedTitle.trim().slice(0, 120)
          : heuristic.requestedTitle,
      requestedDateText:
        heuristic.requestedDateText ||
        (typeof parsed.requestedDateText === 'string' && parsed.requestedDateText.trim()
          ? parsed.requestedDateText.trim()
          : undefined),
      rangeStartIso: isDateAmbiguous
        ? undefined
        : heuristic.rangeStartIso ?? aiRangeStart,
      rangeEndIso: isDateAmbiguous
        ? undefined
        : heuristic.rangeEndIso ?? aiRangeEnd,
      proposedStartIso: isDateAmbiguous
        ? undefined
        : heuristic.proposedStartIso ?? aiProposed,
      requestedDurationMinutes: finalDuration,
      durationSource: finalDurationSource,
      senderTimeZoneMention:
        heuristic.senderTimeZoneMention ||
        (typeof parsed.senderTimeZoneMention === 'string' &&
        parsed.senderTimeZoneMention.trim()
          ? parsed.senderTimeZoneMention.trim()
          : undefined),
      isDateAmbiguous,
      ambiguityReason:
        heuristic.ambiguityReason ||
        (typeof parsed.ambiguityReason === 'string' && parsed.ambiguityReason.trim()
          ? parsed.ambiguityReason.trim()
          : undefined),
      clarificationQuestion:
        heuristic.clarificationQuestion ||
        (typeof parsed.clarificationQuestion === 'string' &&
        parsed.clarificationQuestion.trim()
          ? parsed.clarificationQuestion.trim()
          : isDateAmbiguous
            ? 'Could you clarify the specific meeting date or date range before I propose times?'
            : undefined),
      confidence: isDateAmbiguous
        ? 'low'
        : heuristic.rangeStartIso || aiRangeStart
          ? 'high'
          : heuristic.confidence,
      extractedVia: 'gemini_ai',
    };
  } catch {
    return heuristic;
  }
}

export function findSuitableSlotsForEmailRequest(params: {
  emailRequest?: EmailSchedulingRequestDetails;
  clarificationWindowOverride?: {
    startIso: string;
    endIso: string;
    label: string;
  };
  prefs: CalendarSchedulePreferences;
  events: CalendarEventRecord[];
  busyBlocks: CalendarBusyBlock[];
  nowMs: number;
  maxSlots?: number;
}): {
  slots: CalendarAvailableSlot[];
  windowStartMs: number;
  windowEndMs: number;
  usedFallbackWindow: boolean;
  rangeNote?: string;
} {
  const timeZone = normalizeTimeZone(params.prefs.timeZone);
  const maxSlots = clampInt(params.maxSlots, 3, 1, 10);
  const durationMinutes =
    params.emailRequest?.requestedDurationMinutes ?? params.prefs.durationMinutes;
  const earliestAllowedMs =
    params.nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000;

  let windowStartMs = earliestAllowedMs;
  let windowEndMs =
    params.nowMs + Math.max(72, params.prefs.lookaheadHours) * 60 * 60_000;

  if (params.clarificationWindowOverride) {
    const oStart = Date.parse(params.clarificationWindowOverride.startIso);
    const oEnd = Date.parse(params.clarificationWindowOverride.endIso);
    if (Number.isFinite(oStart) && Number.isFinite(oEnd) && oEnd > oStart) {
      windowStartMs = Math.max(earliestAllowedMs, oStart);
      windowEndMs = Math.max(windowStartMs + 60 * 60_000, oEnd);
    }
  } else if (
    params.emailRequest?.rangeStartIso &&
    params.emailRequest?.rangeEndIso
  ) {
    const rStart = Date.parse(params.emailRequest.rangeStartIso);
    const rEnd = Date.parse(params.emailRequest.rangeEndIso);
    if (Number.isFinite(rStart) && Number.isFinite(rEnd) && rEnd > rStart) {
      windowStartMs = Math.max(earliestAllowedMs, rStart);
      windowEndMs = Math.max(windowStartMs + 60 * 60_000, rEnd);
    }
  } else if (params.emailRequest?.proposedStartIso) {
    const pStart = Date.parse(params.emailRequest.proposedStartIso);
    if (Number.isFinite(pStart)) {
      const pParts = getZonedDateParts(pStart, timeZone);
      const dayBounds = dayBoundsInTimeZone(
        pParts.year,
        pParts.month,
        pParts.day,
        timeZone
      );
      windowStartMs = Math.max(earliestAllowedMs, dayBounds.startMs);
      windowEndMs = Math.max(windowStartMs + 60 * 60_000, dayBounds.endMs);
    }
  }

  let slots = suggestAvailableTimeSlots({
    events: params.events,
    busyBlocks: params.busyBlocks,
    prefs: params.prefs,
    windowStartMs,
    windowEndMs,
    durationMinutes,
    maxSlots,
    spreadAcrossWindow: true,
  });

  if (slots.length > 0) {
    return {
      slots,
      windowStartMs,
      windowEndMs,
      usedFallbackWindow: false,
    };
  }

  // Fallback if the requested day/range had zero remaining capacity inside working hours
  const fallbackEndMs = Math.max(
    windowEndMs,
    params.nowMs + Math.max(168, params.prefs.lookaheadHours) * 60 * 60_000
  );
  slots = suggestAvailableTimeSlots({
    events: params.events,
    busyBlocks: params.busyBlocks,
    prefs: params.prefs,
    windowStartMs: earliestAllowedMs,
    windowEndMs: fallbackEndMs,
    durationMinutes,
    maxSlots,
    spreadAcrossWindow: true,
  });

  return {
    slots,
    windowStartMs,
    windowEndMs: fallbackEndMs,
    usedFallbackWindow: slots.length > 0,
    ...(slots.length > 0
      ? {
          rangeNote:
            'No openings remained inside the initially requested date window during working hours, so nearby open times were included instead.',
        }
      : {
          rangeNote: `No open ${durationMinutes}-minute slots found within ${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd} ${timeZone}.`,
        }),
  };
}

export async function generateSchedulingReplyDraftWithAI(params: {
  workflowName: string;
  email?: FetchedGmailItem;
  emailRequest?: EmailSchedulingRequestDetails;
  suggestedSlots: CalendarAvailableSlot[];
  prefs: CalendarSchedulePreferences;
  clarificationNeeded?: boolean;
  clarificationQuestion?: string;
  useAi?: boolean;
}): Promise<{ to: string; subject: string; bodyText: string }> {
  const sender = extractEmailSenderInfo(
    params.email?.replyTo || params.email?.from || params.emailRequest?.from || ''
  );
  const to = params.emailRequest?.senderEmail || sender.email;
  const rawSubj = (
    params.email?.subject ||
    params.emailRequest?.subject ||
    params.emailRequest?.requestedTitle ||
    'Meeting request'
  ).trim();
  const subject = /^re:/i.test(rawSubj) ? rawSubj : `Re: ${rawSubj}`;
  const greetingName = params.emailRequest?.senderName || sender.name || 'there';
  const greetingFirst = greetingName.split(/\s+/)[0] || 'there';
  const duration =
    params.emailRequest?.requestedDurationMinutes ?? params.prefs.durationMinutes;

  let deterministicBody: string;
  if (params.clarificationNeeded) {
    deterministicBody = [
      `Hi ${greetingFirst},`,
      '',
      'Thanks for reaching out about scheduling a meeting.',
      params.clarificationQuestion ||
        'Before I share available times, could you clarify which specific date or date range works best for you?',
      '',
      `Once you confirm your preferred date window, I can send over ${params.suggestedSlots.length || 3} open ${duration}-minute options in ${params.prefs.timeZone}.`,
      '',
      'Best regards,',
    ].join('\n');
  } else if (params.suggestedSlots.length > 0) {
    const slotLines = params.suggestedSlots.map(
      (s, i) => `${i + 1}. ${s.localLabel} (${s.durationMinutes} min)`
    );
    deterministicBody = [
      `Hi ${greetingFirst},`,
      '',
      `Thanks for reaching out! Here are ${params.suggestedSlots.length} available ${duration}-minute times during my working hours (${params.prefs.timeZone}):`,
      '',
      ...slotLines,
      '',
      'Please let me know which option works best for you, and I will confirm and send the calendar invitation.',
      '',
      'Best regards,',
    ].join('\n');
  } else {
    deterministicBody = [
      `Hi ${greetingFirst},`,
      '',
      `Thanks for reaching out about scheduling a ${duration}-minute meeting.`,
      `I checked my calendar during working hours (${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd} ${params.prefs.timeZone}), and I do not have an open slot left in that window.`,
      'Could you share another day or week that works on your end?',
      '',
      'Best regards,',
    ].join('\n');
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (
    params.useAi === false ||
    !apiKey ||
    apiKey === 'MY_GEMINI_API_KEY'
  ) {
    return { to, subject, bodyText: deterministicBody };
  }

  try {
    const slotLabels = params.suggestedSlots.map((s) => s.localLabel);
    const prompt = [
      'Write a concise, polite, ready-to-send email reply body (plain text only, no markdown, no placeholder brackets like [Your Name]).',
      `Recipient greeting name: ${greetingFirst}`,
      `Email subject context: ${rawSubj}`,
      `Duration: ${duration} minutes`,
      `Timezone: ${params.prefs.timeZone}`,
      params.clarificationNeeded
        ? `Goal: Politely ask for clarification on the ambiguous date: ${params.clarificationQuestion || params.emailRequest?.ambiguityReason || 'specific date/range'}.`
        : slotLabels.length > 0
          ? `Goal: Propose ONLY these exact available time options verbatim (include every single option string verbatim):\n${slotLabels.map((l, i) => `${i + 1}. ${l}`).join('\n')}`
          : 'Goal: Politely explain no slots are open in the requested window and ask for alternative dates.',
      'End cleanly with "Best regards," (no invented names). Keep under 160 words.',
    ].join('\n');

    const { response } = await generateContentWithFallback(
      {
        contents: prompt,
        config: {
          temperature: 0.25,
        },
      },
      {
        callerContext: 'execution',
        totalBudgetMs: 10_000,
      }
    );

    const aiText = response.text?.trim();
    if (!aiText) {
      return { to, subject, bodyText: deterministicBody };
    }

    // Strict guardrail: if slots exist, every exact slot localLabel must appear verbatim
    if (!params.clarificationNeeded && slotLabels.length > 0) {
      const preservesAllSlots = slotLabels.every((label) =>
        aiText.includes(label)
      );
      if (!preservesAllSlots) {
        return { to, subject, bodyText: deterministicBody };
      }
    }

    return { to, subject, bodyText: aiText };
  } catch {
    return { to, subject, bodyText: deterministicBody };
  }
}

async function extractEmailSchedulingIntentWithAI(params: {
  ctx: WorkflowExecutionContext;
  prefs: CalendarSchedulePreferences;
  nowMs?: number;
}): Promise<EmailSchedulingRequestDetails | null> {
  const email = pickBestMeetingRequestEmail(params.ctx.gmailMessages);
  if (!email) return null;
  return analyzeEmailMeetingRequest({
    email,
    prefs: params.prefs,
    nowMs: params.nowMs,
  });
}

export async function buildCalendarPreviewPlan(params: {
  ctx: WorkflowExecutionContext;
  stepConfig: Record<string, unknown>;
  operationKind: CalendarActionOperationKind;
  prefs: CalendarSchedulePreferences;
  events: CalendarEventRecord[];
  busyBlocks: CalendarBusyBlock[];
  nowMs?: number;
  priorPreview?: CalendarPreviewPlan;
  clarificationWindowOverride?: {
    startIso: string;
    endIso: string;
    label: string;
  };
  maxSuggestedSlots?: number;
}): Promise<CalendarPreviewPlan> {
  const nowMs = params.nowMs ?? Date.now();
  const cfg = params.stepConfig;
  const reminders = buildCalendarReminderConfig(params.prefs);
  const warnings: string[] = [];
  const operations: CalendarPlannedOperation[] = [];

  const activeOverride =
    params.clarificationWindowOverride ??
    params.priorPreview?.clarificationWindowOverride;

  let emailSchedulingRequest = params.priorPreview?.emailSchedulingRequest;
  if (params.ctx.gmailMessages.length > 0) {
    const bestEmail = pickBestMeetingRequestEmail(params.ctx.gmailMessages);
    if (
      bestEmail &&
      (!emailSchedulingRequest || emailSchedulingRequest.messageId !== bestEmail.id)
    ) {
      emailSchedulingRequest = await extractEmailSchedulingIntentWithAI({
        ctx: params.ctx,
        prefs: params.prefs,
        nowMs,
      }) ?? undefined;
    }
  }

  const effectiveDurationMinutes =
    typeof cfg.durationMinutes === 'number' && Number.isFinite(cfg.durationMinutes)
      ? clampInt(cfg.durationMinutes, params.prefs.durationMinutes, 5, 480)
      : emailSchedulingRequest?.requestedDurationMinutes ??
        params.prefs.durationMinutes;

  const explicitMaxSlots =
    typeof cfg.maxSlots === 'number' && Number.isFinite(cfg.maxSlots)
      ? clampInt(cfg.maxSlots, 3, 1, 10)
      : params.maxSuggestedSlots ?? (emailSchedulingRequest ? 3 : 6);

  const clarificationNeeded = Boolean(
    emailSchedulingRequest?.isDateAmbiguous && !activeOverride
  );
  const clarificationPrompt = clarificationNeeded
    ? emailSchedulingRequest?.clarificationQuestion ||
      emailSchedulingRequest?.ambiguityReason ||
      'Please clarify the requested meeting date or date range before proposing times.'
    : undefined;

  const conflicts = detectCalendarConflicts(
    params.events,
    params.prefs.bufferMinutes,
    params.prefs.timeZone
  );

  let windowEndMs =
    nowMs + Math.max(24, params.prefs.lookaheadHours) * 60 * 60_000;
  let suggestedSlots: CalendarAvailableSlot[] = [];

  if (clarificationNeeded) {
    warnings.push(
      `Date clarification required before proposing meeting times: ${clarificationPrompt}`
    );
  } else if (emailSchedulingRequest || activeOverride) {
    const slotSearch = findSuitableSlotsForEmailRequest({
      emailRequest: emailSchedulingRequest,
      clarificationWindowOverride: activeOverride,
      prefs: params.prefs,
      events: params.events,
      busyBlocks: params.busyBlocks,
      nowMs,
      maxSlots: explicitMaxSlots,
    });
    suggestedSlots = slotSearch.slots;
    windowEndMs = slotSearch.windowEndMs;
    if (slotSearch.rangeNote) {
      warnings.push(slotSearch.rangeNote);
    }
  } else {
    suggestedSlots = suggestAvailableTimeSlots({
      events: params.events,
      busyBlocks: params.busyBlocks,
      prefs: params.prefs,
      windowStartMs: nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
      windowEndMs,
      durationMinutes: effectiveDurationMinutes,
      maxSlots: explicitMaxSlots,
    });
  }

  let availabilityReport: CalendarAvailabilityReport | undefined;

  if (
    params.operationKind === 'create_event' ||
    params.operationKind === 'update_event' ||
    params.operationKind === 'cancel_event' ||
    params.operationKind === 'set_reminders'
  ) {
    const rawEventTitle =
      typeof cfg.eventTitle === 'string' ? cfg.eventTitle.trim() : '';
    const rawTargetQuery =
      typeof cfg.targetEventQuery === 'string' ? cfg.targetEventQuery.trim() : '';
    const rawTargetId =
      typeof cfg.targetEventId === 'string' ? cfg.targetEventId.trim() : '';
    const rawProposedStart =
      typeof cfg.proposedStartIso === 'string' ? cfg.proposedStartIso.trim() : '';
    const rawLocation =
      typeof cfg.location === 'string' ? cfg.location.trim() : '';
    const rawDescription =
      typeof cfg.eventDescription === 'string' ? cfg.eventDescription.trim() : '';
    const configAttendees = parseAttendeesList(cfg.attendees);

    if (params.operationKind === 'create_event') {
      const proposedTitle =
        rawEventTitle ||
        emailSchedulingRequest?.requestedTitle ||
        (params.ctx.gmailMessages[0]?.subject
          ? `Meeting: ${params.ctx.gmailMessages[0].subject}`.slice(0, 120)
          : `${params.ctx.workflowName} Meeting`);

      const mergedAttendees = Array.from(
        new Set([
          ...configAttendees,
          ...(emailSchedulingRequest?.senderEmail
            ? [emailSchedulingRequest.senderEmail]
            : []),
        ])
      );

      const requiresTimeConfirmation = Boolean(
        emailSchedulingRequest && !rawProposedStart
      );

      if (clarificationNeeded) {
        // Still record a placeholder create op requiring clarification + time confirmation
        const opId = 'cal_create_1';
        operations.push({
          opId,
          kind: 'create',
          calendarId: params.prefs.calendarId,
          calendarName: params.prefs.calendarName,
          timeZone: params.prefs.timeZone,
          isRecurring: false,
          recurringScope: params.prefs.recurringScope,
          proposedTitle,
          attendees: mergedAttendees,
          sendUpdates: params.prefs.sendUpdates,
          reminders,
          availabilityChecked: false,
          availabilityStatus: 'unverified',
          availabilitySummary:
            clarificationPrompt ||
            'Waiting for date clarification before checking calendar availability.',
          conflictReasons: [],
          alternativeSlots: [],
          reason:
            'Date in the incoming email is ambiguous — clarify the target date before proposing slots or creating an event.',
          selected: false,
          requiresTimeConfirmation: true,
          idempotencyKey: `calop:${params.ctx.workflowId}:${params.ctx.executionId}:${opId}`,
        });
      } else {
        let chosenStartMs =
          parseProposedStartMs(rawProposedStart, params.prefs.timeZone) ??
          (!requiresTimeConfirmation
            ? parseProposedStartMs(
                emailSchedulingRequest?.proposedStartIso,
                params.prefs.timeZone
              )
            : null);
        const durationMs = effectiveDurationMinutes * 60_000;

        if (!chosenStartMs && suggestedSlots.length > 0) {
          chosenStartMs = suggestedSlots[0].startMs;
          if (!requiresTimeConfirmation) {
            warnings.push(
              `No fixed start time was specified, so FlowPilot checked your availability and pre-selected the earliest free slot (${suggestedSlots[0].localLabel}). You can pick another open slot before approving.`
            );
          }
        }

        if (!chosenStartMs) {
          warnings.push(
            `No open ${effectiveDurationMinutes}-minute slots were found within the searched window (${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd} ${params.prefs.timeZone}).`
          );
        } else {
          const chosenEndMs = chosenStartMs + durationMs;
          const avail = checkAvailabilityForProposedWindow({
            startMs: chosenStartMs,
            endMs: chosenEndMs,
            prefs: params.prefs,
            events: params.events,
            busyBlocks: params.busyBlocks,
            windowStartMs:
              nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
            windowEndMs,
          });
          availabilityReport = avail;

          if (!avail.isProposedSlotAvailable) {
            warnings.push(
              `${avail.summary} Select one of the available suggested slots below before approving.`
            );
          }

          const opId = 'cal_create_1';
          const priorConfirmed = Boolean(params.priorPreview?.eventConfirmed);
          operations.push({
            opId,
            kind: 'create',
            calendarId: params.prefs.calendarId,
            calendarName: params.prefs.calendarName,
            timeZone: params.prefs.timeZone,
            isRecurring: false,
            recurringScope: params.prefs.recurringScope,
            proposedTitle,
            proposedStartIso: avail.proposedStartIso,
            proposedEndIso: avail.proposedEndIso,
            proposedLocalRangeLabel: formatLocalRangeLabel(
              chosenStartMs,
              chosenEndMs,
              params.prefs.timeZone
            ),
            ...(rawLocation ? { proposedLocation: rawLocation } : {}),
            ...(rawDescription ? { proposedDescription: rawDescription } : {}),
            attendees: mergedAttendees,
            sendUpdates: params.prefs.sendUpdates,
            reminders,
            availabilityChecked: true,
            availabilityStatus: avail.isProposedSlotAvailable
              ? 'available'
              : avail.outsideWorkingHours
                ? 'outside_working_hours'
                : 'conflict_detected',
            availabilitySummary: avail.summary,
            conflictReasons: avail.blockingEvents.map((b) => b.reason),
            alternativeSlots:
              suggestedSlots.length > 0 ? suggestedSlots : avail.alternativeSlots,
            reason: requiresTimeConfirmation
              ? 'Calendar event will only be created after you confirm one of the available meeting times.'
              : avail.isProposedSlotAvailable
                ? 'Checked calendar & FreeBusy availability before proposing this meeting time.'
                : 'Conflict or working-hours violation detected — pick an available alternative slot before approving.',
            selected: requiresTimeConfirmation
              ? priorConfirmed && avail.isProposedSlotAvailable
              : avail.isProposedSlotAvailable,
            requiresTimeConfirmation,
            idempotencyKey: `calop:${params.ctx.workflowId}:${params.ctx.executionId}:${opId}`,
          });
        }
      }
    } else if (
      params.operationKind === 'update_event' ||
      params.operationKind === 'cancel_event' ||
      params.operationKind === 'set_reminders'
    ) {
      const targetEvent =
        findMatchingTargetEvent({
          events: params.events,
          targetEventId: rawTargetId,
          targetEventQuery: rawTargetQuery,
          fallbackTitle: rawEventTitle,
        }) ??
        // If conflicts exist and user asks to reschedule/update conflicting meeting, select the conflicting secondary event
        (conflicts[0]?.eventB
          ? params.events.find((e) => e.id === conflicts[0].eventB?.id) ?? null
          : null) ??
        params.events[0] ??
        null;

      if (!targetEvent) {
        warnings.push(
          `No matching upcoming calendar event was found in ${params.prefs.calendarName} for "${rawTargetQuery || rawEventTitle || 'your criteria'}".`
        );
      } else {
        const opKind =
          params.operationKind === 'update_event'
            ? 'update'
            : params.operationKind === 'cancel_event'
              ? 'cancel'
              : 'set_reminders';

        const isRecurring = targetEvent.isRecurring;
        if (isRecurring) {
          warnings.push(
            `"${targetEvent.summary}" is part of a recurring series. Confirm whether this change applies only to this occurrence or the entire series before approving.`
          );
        }
        if (targetEvent.attendeeCount > 0 && opKind !== 'set_reminders') {
          warnings.push(
            `"${targetEvent.summary}" has ${targetEvent.attendeeCount} attendee(s). Notifications follow your sendUpdates setting (${params.prefs.sendUpdates}).`
          );
        }

        let proposedStartMs = targetEvent.startMs;
        let proposedEndMs = targetEvent.endMs;
        let availStatus: CalendarPlannedOperation['availabilityStatus'] = 'available';
        let availSummary = 'Target event confirmed in calendar.';
        let conflictReasons: string[] = [];
        let alternativeSlots = suggestedSlots.slice(0, 5);

        if (opKind === 'update') {
          const explicitStart = parseProposedStartMs(
            rawProposedStart,
            params.prefs.timeZone
          );
          const durationMs =
            targetEvent.endMs > targetEvent.startMs
              ? targetEvent.endMs - targetEvent.startMs
              : params.prefs.durationMinutes * 60_000;

          if (explicitStart) {
            proposedStartMs = explicitStart;
            proposedEndMs = explicitStart + durationMs;
          } else {
            const cleanSlots = suggestAvailableTimeSlots({
              events: params.events,
              busyBlocks: params.busyBlocks,
              prefs: params.prefs,
              windowStartMs:
                nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
              windowEndMs,
              durationMinutes: Math.max(5, Math.round(durationMs / 60_000)),
              maxSlots: 5,
              excludeEventId: targetEvent.id,
            });
            alternativeSlots = cleanSlots;
            if (cleanSlots.length > 0) {
              proposedStartMs = cleanSlots[0].startMs;
              proposedEndMs = cleanSlots[0].endMs;
            }
          }

          const avail = checkAvailabilityForProposedWindow({
            startMs: proposedStartMs,
            endMs: proposedEndMs,
            prefs: params.prefs,
            events: params.events,
            busyBlocks: params.busyBlocks,
            excludeEventId: targetEvent.id,
            windowStartMs:
              nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
            windowEndMs,
          });
          availabilityReport = avail;
          availStatus = avail.isProposedSlotAvailable
            ? 'available'
            : avail.outsideWorkingHours
              ? 'outside_working_hours'
              : 'conflict_detected';
          availSummary = avail.summary;
          conflictReasons = avail.blockingEvents.map((b) => b.reason);
          alternativeSlots = avail.alternativeSlots;
        }

        const mergedAttendees = Array.from(
          new Set([
            ...targetEvent.attendees.map((a) => a.email),
            ...configAttendees,
          ])
        );

        const opId = `cal_${opKind}_1`;
        operations.push({
          opId,
          kind: opKind,
          calendarId: params.prefs.calendarId,
          calendarName: params.prefs.calendarName,
          timeZone: params.prefs.timeZone,
          targetEventId: targetEvent.id,
          ...(targetEvent.recurringEventId
            ? { recurringEventId: targetEvent.recurringEventId }
            : {}),
          isRecurring,
          recurringScope: params.prefs.recurringScope,
          ...(targetEvent.originalStartTimeIso
            ? { originalStartTimeIso: targetEvent.originalStartTimeIso }
            : {}),
          targetEventSummary: targetEvent.summary,
          currentStartIso: formatIsoOffsetInTimeZone(
            targetEvent.startMs,
            params.prefs.timeZone
          ),
          currentEndIso: formatIsoOffsetInTimeZone(
            targetEvent.endMs,
            params.prefs.timeZone
          ),
          currentLocalRangeLabel:
            targetEvent.localRangeLabel ||
            formatLocalRangeLabel(
              targetEvent.startMs,
              targetEvent.endMs,
              params.prefs.timeZone
            ),
          proposedTitle: rawEventTitle || targetEvent.summary,
          ...(opKind === 'update'
            ? {
                proposedStartIso: formatIsoOffsetInTimeZone(
                  proposedStartMs,
                  params.prefs.timeZone
                ),
                proposedEndIso: formatIsoOffsetInTimeZone(
                  proposedEndMs,
                  params.prefs.timeZone
                ),
                proposedLocalRangeLabel: formatLocalRangeLabel(
                  proposedStartMs,
                  proposedEndMs,
                  params.prefs.timeZone
                ),
              }
            : {}),
          ...(rawLocation || targetEvent.location
            ? { proposedLocation: rawLocation || targetEvent.location }
            : {}),
          ...(rawDescription || targetEvent.description
            ? { proposedDescription: rawDescription || targetEvent.description }
            : {}),
          attendees: mergedAttendees,
          sendUpdates: opKind === 'set_reminders' ? 'none' : params.prefs.sendUpdates,
          reminders,
          availabilityChecked: true,
          availabilityStatus: availStatus,
          availabilitySummary: availSummary,
          conflictReasons,
          alternativeSlots,
          reason:
            opKind === 'cancel'
              ? `Requires explicit confirmation before cancelling "${targetEvent.summary}".`
              : opKind === 'set_reminders'
                ? `Applies ${describeReminderConfig(reminders)} to "${targetEvent.summary}" after approval.`
                : `Moves/updates "${targetEvent.summary}" with availability verified before applying.`,
          selected: opKind !== 'update' || availStatus === 'available',
          idempotencyKey: `calop:${params.ctx.workflowId}:${params.ctx.executionId}:${opId}`,
        });
      }
    }
  } else if (
    params.operationKind === 'check_availability' ||
    params.operationKind === 'suggest_slots'
  ) {
    const rawProposedStart =
      typeof cfg.proposedStartIso === 'string' ? cfg.proposedStartIso.trim() : '';
    const candidateMs = parseProposedStartMs(rawProposedStart, params.prefs.timeZone);
    if (candidateMs) {
      availabilityReport = checkAvailabilityForProposedWindow({
        startMs: candidateMs,
        endMs: candidateMs + effectiveDurationMinutes * 60_000,
        prefs: params.prefs,
        events: params.events,
        busyBlocks: params.busyBlocks,
        windowStartMs: nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
        windowEndMs,
      });
    } else {
      availabilityReport = {
        timeZone: params.prefs.timeZone,
        windowStartIso: formatIsoOffsetInTimeZone(nowMs, params.prefs.timeZone),
        windowEndIso: formatIsoOffsetInTimeZone(windowEndMs, params.prefs.timeZone),
        checkedCalendars: [params.prefs.calendarId],
        busyBlocks: params.busyBlocks,
        isProposedSlotAvailable: suggestedSlots.length > 0,
        blockingEvents: [],
        outsideWorkingHours: false,
        insufficientBuffer: false,
        summary: clarificationNeeded
          ? `Clarification needed before suggesting times (${clarificationPrompt}).`
          : `Checked FreeBusy & ${params.events.length} calendar event(s): found ${suggestedSlots.length} available ${effectiveDurationMinutes}-minute slot(s) in ${params.prefs.timeZone}.`,
      };
    }
  }

  const readyOperationCount = operations.filter(
    (op) =>
      op.selected &&
      (op.kind === 'cancel' ||
        op.kind === 'set_reminders' ||
        op.availabilityStatus === 'available')
  ).length;
  const blockedOperationCount = operations.length - readyOperationCount;

  const planHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        calendarId: params.prefs.calendarId,
        timeZone: params.prefs.timeZone,
        operationKind: params.operationKind,
        clarificationNeeded,
        ops: operations.map((o) => ({
          opId: o.opId,
          kind: o.kind,
          targetEventId: o.targetEventId,
          proposedStartIso: o.proposedStartIso,
          proposedEndIso: o.proposedEndIso,
          proposedTitle: o.proposedTitle,
        })),
      })
    )
    .digest('hex')
    .slice(0, 16);

  const summary = clarificationNeeded
    ? `Meeting request received from ${emailSchedulingRequest?.senderEmail || 'sender'}, but the requested date is ambiguous — waiting for your clarification.`
    : emailSchedulingRequest && params.operationKind === 'suggest_slots'
      ? `Found ${suggestedSlots.length} available ${effectiveDurationMinutes}-minute slot(s) in ${params.prefs.timeZone} during working hours (${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd}).`
      : operations.length > 0
        ? `${operations.length} Google Calendar change(s) prepared in ${params.prefs.timeZone} (${readyOperationCount} ready, ${blockedOperationCount} needing confirmation) — awaiting your approval.`
        : `Read ${params.events.length} calendar event(s) in ${params.prefs.timeZone}; found ${conflicts.length} conflict(s) and ${suggestedSlots.length} open slot(s).`;

  return {
    planId: params.priorPreview?.planId ?? `calplan_${nowMs}`,
    planHash,
    operationKind: params.operationKind,
    calendarId: params.prefs.calendarId,
    calendarName: params.prefs.calendarName,
    ...(params.prefs.calendarAccountEmail
      ? { calendarAccountEmail: params.prefs.calendarAccountEmail }
      : {}),
    timeZone: params.prefs.timeZone,
    preferences: {
      ...params.prefs,
      durationMinutes: effectiveDurationMinutes,
    },
    upcomingEvents: params.events.slice(0, 25),
    ...(availabilityReport ? { availability: availabilityReport } : {}),
    conflicts,
    suggestedSlots,
    operations,
    readyOperationCount,
    blockedOperationCount,
    warnings,
    summary,
    ...(emailSchedulingRequest ? { emailSchedulingRequest } : {}),
    ...(clarificationNeeded ? { clarificationNeeded } : {}),
    ...(clarificationPrompt ? { clarificationPrompt } : {}),
    ...(activeOverride ? { clarificationWindowOverride: activeOverride } : {}),
    ...(params.priorPreview?.replyDraft
      ? { replyDraft: params.priorPreview.replyDraft }
      : {}),
    ...(params.priorPreview?.eventConfirmed
      ? { eventConfirmed: params.priorPreview.eventConfirmed }
      : {}),
    createdAtMs: params.priorPreview?.createdAtMs ?? nowMs,
  };
}

export async function recordCalendarAuditLog(
  entry: Omit<CalendarAuditLogEntry, 'id' | 'createdAtMs'>
): Promise<CalendarAuditLogEntry> {
  const createdAtMs = Date.now();
  const id = `calaudit_${createdAtMs}_${crypto.randomBytes(4).toString('hex')}`;
  const fullEntry: CalendarAuditLogEntry = {
    ...entry,
    id,
    createdAtMs,
  };
  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(entry.uid)
      .collection('calendarAuditLogs')
      .doc(id)
      .set({
        ...fullEntry,
        createdAt: FieldValue.serverTimestamp(),
      });
  } catch (err) {
    safeLogWarn('calendar_automation', 'Failed to record audit log', err);
  }
  return fullEntry;
}

async function hasExistingCalendarOpIdempotency(
  uid: string,
  idempotencyKey: string
): Promise<CalendarAuditLogEntry | null> {
  try {
    const db = getAdminFirestore();
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection('calendarAuditLogs')
      .where('idempotencyKey', '==', idempotencyKey)
      .limit(5)
      .get();
    for (const doc of snap.docs) {
      const data = doc.data() as CalendarAuditLogEntry;
      if (data.status === 'applied') {
        return data;
      }
    }
  } catch {
    // Non-fatal fallback
  }
  return null;
}

export async function applyApprovedCalendarPlan(params: {
  uid: string;
  workflowId: string;
  workflowName: string;
  executionId: string;
  preview: CalendarPreviewPlan;
  userDecisions?: Record<string, CalendarUserDecision>;
  apiFetch: CalendarApiFetcher;
  liveEvents?: CalendarEventRecord[];
  liveBusyBlocks?: CalendarBusyBlock[];
}): Promise<CalendarReportSummary> {
  const appliedChanges: CalendarAppliedChangeRecord[] = [];
  let createdCount = 0;
  let updatedCount = 0;
  let cancelledCount = 0;
  let reminderUpdatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let attendeesNotifiedCount = 0;

  const eventsToVerify = params.liveEvents ?? params.preview.upcomingEvents;
  const busyToVerify =
    params.liveBusyBlocks ?? params.preview.availability?.busyBlocks;

  for (const op of params.preview.operations) {
    const decision = params.userDecisions?.[op.opId];
    const shouldApply = decision
      ? decision.action === 'apply'
      : op.selected;

    const effectiveSendUpdates: CalendarSendUpdatesMode =
      decision?.sendUpdates ?? op.sendUpdates;
    const effectiveRecurringScope: CalendarRecurringScope =
      decision?.recurringScope ?? op.recurringScope;

    if (!shouldApply) {
      skippedCount += 1;
      const skippedRec: CalendarAppliedChangeRecord = {
        opId: op.opId,
        kind: op.kind,
        status: 'skipped',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        ...(op.targetEventId ? { eventId: op.targetEventId } : {}),
        title: op.proposedTitle,
        startIso: op.proposedStartIso ?? op.currentStartIso,
        endIso: op.proposedEndIso ?? op.currentEndIso,
        localRangeLabel: op.proposedLocalRangeLabel ?? op.currentLocalRangeLabel,
        attendeesNotified: 0,
        sendUpdates: effectiveSendUpdates,
        recurringScope: effectiveRecurringScope,
        isRecurring: op.isRecurring,
      };
      appliedChanges.push(skippedRec);
      await recordCalendarAuditLog({
        uid: params.uid,
        workflowId: params.workflowId,
        workflowName: params.workflowName,
        executionId: params.executionId,
        opId: op.opId,
        idempotencyKey: op.idempotencyKey,
        kind: op.kind,
        status: 'skipped',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        eventId: op.targetEventId,
        title: op.proposedTitle,
        startIso: skippedRec.startIso,
        endIso: skippedRec.endIso,
        localRangeLabel: skippedRec.localRangeLabel,
        isRecurring: op.isRecurring,
        recurringScope: effectiveRecurringScope,
        sendUpdates: effectiveSendUpdates,
        attendeesCount: op.attendees.length,
        reminderSummary: describeReminderConfig(op.reminders),
      });
      continue;
    }

    // Refuse creating unconfirmed Gmail-scheduled events without explicit slot/time confirmation
    if (
      op.kind === 'create' &&
      op.requiresTimeConfirmation &&
      !params.preview.eventConfirmed &&
      !decision?.chosenSlotId &&
      !decision?.confirmed
    ) {
      failedCount += 1;
      const errMsg = `Refused to create "${op.proposedTitle}" because the meeting time has not been explicitly confirmed yet.`;
      appliedChanges.push({
        opId: op.opId,
        kind: op.kind,
        status: 'failed',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        title: op.proposedTitle,
        attendeesNotified: 0,
        sendUpdates: effectiveSendUpdates,
        recurringScope: effectiveRecurringScope,
        isRecurring: op.isRecurring,
        error: errMsg,
      });
      continue;
    }

    // Resolve chosen alternative slot if the user selected one
    let startIso = op.proposedStartIso;
    let endIso = op.proposedEndIso;
    let localRangeLabel = op.proposedLocalRangeLabel;
    let availabilityOk = op.availabilityStatus === 'available';

    if (decision?.chosenSlotId) {
      const pickedSlot =
        op.alternativeSlots.find((s) => s.slotId === decision.chosenSlotId) ??
        params.preview.suggestedSlots.find((s) => s.slotId === decision.chosenSlotId);
      if (pickedSlot) {
        const recheck = checkAvailabilityForProposedWindow({
          startMs: pickedSlot.startMs,
          endMs: pickedSlot.endMs,
          prefs: params.preview.preferences,
          events: eventsToVerify,
          busyBlocks: busyToVerify,
          excludeEventId: op.targetEventId,
        });
        startIso = pickedSlot.startIso;
        endIso = pickedSlot.endIso;
        localRangeLabel = pickedSlot.localLabel;
        availabilityOk = recheck.isProposedSlotAvailable;
      }
    } else if (
      (op.kind === 'create' || op.kind === 'update') &&
      availabilityOk &&
      (params.liveEvents || params.liveBusyBlocks) &&
      startIso &&
      endIso
    ) {
      // Re-verify against fresh live FreeBusy/events to prevent concurrent double booking
      const liveStartMs = Date.parse(startIso);
      const liveEndMs = Date.parse(endIso);
      if (Number.isFinite(liveStartMs) && Number.isFinite(liveEndMs)) {
        const liveRecheck = checkAvailabilityForProposedWindow({
          startMs: liveStartMs,
          endMs: liveEndMs,
          prefs: params.preview.preferences,
          events: eventsToVerify,
          busyBlocks: busyToVerify,
          excludeEventId: op.targetEventId,
        });
        availabilityOk = liveRecheck.isProposedSlotAvailable;
      }
    }

    if ((op.kind === 'create' || op.kind === 'update') && !availabilityOk) {
      failedCount += 1;
      const errMsg = `Refused to schedule "${op.proposedTitle}" because the selected slot has a conflict or is outside working hours. Pick an available slot before retrying.`;
      appliedChanges.push({
        opId: op.opId,
        kind: op.kind,
        status: 'failed',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        ...(op.targetEventId ? { eventId: op.targetEventId } : {}),
        title: op.proposedTitle,
        startIso,
        endIso,
        localRangeLabel,
        attendeesNotified: 0,
        sendUpdates: effectiveSendUpdates,
        recurringScope: effectiveRecurringScope,
        isRecurring: op.isRecurring,
        error: errMsg,
      });
      await recordCalendarAuditLog({
        uid: params.uid,
        workflowId: params.workflowId,
        workflowName: params.workflowName,
        executionId: params.executionId,
        opId: op.opId,
        idempotencyKey: op.idempotencyKey,
        kind: op.kind,
        status: 'failed',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        eventId: op.targetEventId,
        title: op.proposedTitle,
        startIso,
        endIso,
        localRangeLabel,
        isRecurring: op.isRecurring,
        recurringScope: effectiveRecurringScope,
        sendUpdates: effectiveSendUpdates,
        attendeesCount: op.attendees.length,
        error: errMsg,
      });
      continue;
    }

    // Idempotency check on retries
    const alreadyDone = await hasExistingCalendarOpIdempotency(
      params.uid,
      op.idempotencyKey
    );
    if (alreadyDone) {
      appliedChanges.push({
        opId: op.opId,
        kind: op.kind,
        status: 'applied',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        eventId: alreadyDone.eventId,
        title: op.proposedTitle,
        startIso,
        endIso,
        localRangeLabel,
        attendeesNotified: 0,
        sendUpdates: effectiveSendUpdates,
        recurringScope: effectiveRecurringScope,
        isRecurring: op.isRecurring,
        htmlLink: alreadyDone.htmlLink,
        deduplicated: true,
      });
      continue;
    }

    try {
      const targetCalendarId = encodeURIComponent(op.calendarId || 'primary');
      const targetEventId =
        op.isRecurring &&
        effectiveRecurringScope === 'series' &&
        op.recurringEventId
          ? op.recurringEventId
          : op.targetEventId;

      if (op.kind === 'create') {
        if (!startIso || !endIso) {
          throw new Error('Missing start/end time for new calendar event.');
        }

        // Verify remotely whether this op already created a Calendar event before crash/timeout
        try {
          const checkUrl = new URL(
            `https://www.googleapis.com/calendar/v3/calendars/${targetCalendarId}/events`
          );
          checkUrl.searchParams.set(
            'privateExtendedProperty',
            `flowpilotIdempotencyKey=${op.idempotencyKey}`
          );
          checkUrl.searchParams.set('maxResults', '1');
          const checkRes = await params.apiFetch({
            url: checkUrl.toString(),
            requiredScopes: ['https://www.googleapis.com/auth/calendar.readonly'],
          });
          if (checkRes.ok) {
            const checkJson = (await checkRes.json().catch(() => ({}))) as {
              items?: RawGoogleCalendarEvent[];
            };
            const existingEvent = (checkJson.items ?? []).find(
              (ev) => ev.status !== 'cancelled' && Boolean(ev.id)
            );
            if (existingEvent?.id) {
              appliedChanges.push({
                opId: op.opId,
                kind: 'create',
                status: 'applied',
                calendarId: op.calendarId,
                calendarName: op.calendarName,
                timeZone: op.timeZone,
                eventId: existingEvent.id,
                title: existingEvent.summary || op.proposedTitle,
                startIso,
                endIso,
                localRangeLabel,
                attendeesNotified: 0,
                sendUpdates: effectiveSendUpdates,
                isRecurring: false,
                reminderSummary: describeReminderConfig(op.reminders),
                htmlLink: existingEvent.htmlLink,
                deduplicated: true,
              });
              await recordCalendarAuditLog({
                uid: params.uid,
                workflowId: params.workflowId,
                workflowName: params.workflowName,
                executionId: params.executionId,
                opId: op.opId,
                idempotencyKey: op.idempotencyKey,
                kind: 'create',
                status: 'applied',
                calendarId: op.calendarId,
                calendarName: op.calendarName,
                timeZone: op.timeZone,
                eventId: existingEvent.id,
                title: existingEvent.summary || op.proposedTitle,
                startIso,
                endIso,
                localRangeLabel,
                isRecurring: false,
                sendUpdates: effectiveSendUpdates,
                attendeesCount: op.attendees.length,
                reminderSummary: describeReminderConfig(op.reminders),
                htmlLink: existingEvent.htmlLink,
              }).catch(() => {});
              continue;
            }
          }
        } catch {
          // Proceed with creation if live extendedProperty check is unavailable
        }

        const url = new URL(
          `https://www.googleapis.com/calendar/v3/calendars/${targetCalendarId}/events`
        );
        if (op.attendees.length > 0) {
          url.searchParams.set('sendUpdates', effectiveSendUpdates);
        } else {
          url.searchParams.set('sendUpdates', 'none');
        }
        const body: Record<string, unknown> = {
          summary: op.proposedTitle,
          start: { dateTime: startIso, timeZone: op.timeZone },
          end: { dateTime: endIso, timeZone: op.timeZone },
          reminders: op.reminders,
          extendedProperties: {
            private: {
              flowpilotIdempotencyKey: op.idempotencyKey,
            },
          },
          ...(op.proposedLocation ? { location: op.proposedLocation } : {}),
          ...(op.proposedDescription ? { description: op.proposedDescription } : {}),
          ...(op.attendees.length > 0
            ? { attendees: op.attendees.map((email) => ({ email })) }
            : {}),
        };
        const res = await params.apiFetch({
          url: url.toString(),
          method: 'POST',
          requiredScopes: CALENDAR_WRITE_SCOPES,
          body,
        });
        const created = (await res.json()) as RawGoogleCalendarEvent;
        createdCount += 1;
        const notified =
          effectiveSendUpdates === 'none' ? 0 : op.attendees.length;
        attendeesNotifiedCount += notified;

        const applied: CalendarAppliedChangeRecord = {
          opId: op.opId,
          kind: 'create',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: created.id,
          title: created.summary || op.proposedTitle,
          startIso,
          endIso,
          localRangeLabel,
          attendeesNotified: notified,
          sendUpdates: effectiveSendUpdates,
          isRecurring: false,
          reminderSummary: describeReminderConfig(op.reminders),
          htmlLink: created.htmlLink,
        };
        appliedChanges.push(applied);
        await recordCalendarAuditLog({
          uid: params.uid,
          workflowId: params.workflowId,
          workflowName: params.workflowName,
          executionId: params.executionId,
          opId: op.opId,
          idempotencyKey: op.idempotencyKey,
          kind: 'create',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: created.id,
          title: applied.title,
          startIso,
          endIso,
          localRangeLabel,
          isRecurring: false,
          sendUpdates: effectiveSendUpdates,
          attendeesCount: op.attendees.length,
          reminderSummary: applied.reminderSummary,
          htmlLink: created.htmlLink,
        });
      } else if (op.kind === 'update') {
        if (!targetEventId || !startIso || !endIso) {
          throw new Error('Missing target event ID or updated timestamps.');
        }
        const url = new URL(
          `https://www.googleapis.com/calendar/v3/calendars/${targetCalendarId}/events/${encodeURIComponent(targetEventId)}`
        );
        url.searchParams.set(
          'sendUpdates',
          op.attendees.length > 0 ? effectiveSendUpdates : 'none'
        );
        const res = await params.apiFetch({
          url: url.toString(),
          method: 'PATCH',
          requiredScopes: CALENDAR_WRITE_SCOPES,
          body: {
            summary: op.proposedTitle,
            start: { dateTime: startIso, timeZone: op.timeZone },
            end: { dateTime: endIso, timeZone: op.timeZone },
            reminders: op.reminders,
            extendedProperties: {
              private: {
                flowpilotIdempotencyKey: op.idempotencyKey,
              },
            },
            ...(op.proposedLocation ? { location: op.proposedLocation } : {}),
            ...(op.proposedDescription ? { description: op.proposedDescription } : {}),
          },
        });
        const updated = (await res.json()) as RawGoogleCalendarEvent;
        updatedCount += 1;
        const notified =
          effectiveSendUpdates === 'none' ? 0 : op.attendees.length;
        attendeesNotifiedCount += notified;

        const applied: CalendarAppliedChangeRecord = {
          opId: op.opId,
          kind: 'update',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: updated.id || targetEventId,
          title: updated.summary || op.proposedTitle,
          startIso,
          endIso,
          localRangeLabel,
          attendeesNotified: notified,
          sendUpdates: effectiveSendUpdates,
          recurringScope: effectiveRecurringScope,
          isRecurring: op.isRecurring,
          reminderSummary: describeReminderConfig(op.reminders),
          htmlLink: updated.htmlLink,
        };
        appliedChanges.push(applied);
        await recordCalendarAuditLog({
          uid: params.uid,
          workflowId: params.workflowId,
          workflowName: params.workflowName,
          executionId: params.executionId,
          opId: op.opId,
          idempotencyKey: op.idempotencyKey,
          kind: 'update',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: applied.eventId,
          title: applied.title,
          startIso,
          endIso,
          localRangeLabel,
          isRecurring: op.isRecurring,
          recurringScope: effectiveRecurringScope,
          sendUpdates: effectiveSendUpdates,
          attendeesCount: op.attendees.length,
          reminderSummary: applied.reminderSummary,
          htmlLink: updated.htmlLink,
        });
      } else if (op.kind === 'cancel') {
        if (!targetEventId) {
          throw new Error('Missing target event ID for cancellation.');
        }

        // Verify live event status before sending DELETE so retries never double-cancel/notify
        let alreadyCancelledRemotely = false;
        try {
          const checkRes = await params.apiFetch({
            url: `https://www.googleapis.com/calendar/v3/calendars/${targetCalendarId}/events/${encodeURIComponent(
              targetEventId
            )}`,
            requiredScopes: ['https://www.googleapis.com/auth/calendar.readonly'],
          });
          if (checkRes.status === 404 || checkRes.status === 410) {
            alreadyCancelledRemotely = true;
          } else if (checkRes.ok) {
            const evJson = (await checkRes.json().catch(() => ({}))) as {
              status?: string;
            };
            if (evJson.status === 'cancelled') {
              alreadyCancelledRemotely = true;
            }
          }
        } catch {
          // Proceed cleanly if pre-check isn't supported
        }

        if (!alreadyCancelledRemotely) {
          const url = new URL(
            `https://www.googleapis.com/calendar/v3/calendars/${targetCalendarId}/events/${encodeURIComponent(targetEventId)}`
          );
          url.searchParams.set(
            'sendUpdates',
            op.attendees.length > 0 ? effectiveSendUpdates : 'none'
          );
          await params.apiFetch({
            url: url.toString(),
            method: 'DELETE',
            requiredScopes: CALENDAR_WRITE_SCOPES,
          });
        }
        cancelledCount += 1;
        const notified =
          alreadyCancelledRemotely || effectiveSendUpdates === 'none'
            ? 0
            : op.attendees.length;
        attendeesNotifiedCount += notified;

        const applied: CalendarAppliedChangeRecord = {
          opId: op.opId,
          kind: 'cancel',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: targetEventId,
          title: op.proposedTitle,
          startIso: op.currentStartIso,
          endIso: op.currentEndIso,
          localRangeLabel: op.currentLocalRangeLabel,
          attendeesNotified: notified,
          sendUpdates: effectiveSendUpdates,
          recurringScope: effectiveRecurringScope,
          isRecurring: op.isRecurring,
        };
        appliedChanges.push(applied);
        await recordCalendarAuditLog({
          uid: params.uid,
          workflowId: params.workflowId,
          workflowName: params.workflowName,
          executionId: params.executionId,
          opId: op.opId,
          idempotencyKey: op.idempotencyKey,
          kind: 'cancel',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: targetEventId,
          title: applied.title,
          startIso: applied.startIso,
          endIso: applied.endIso,
          localRangeLabel: applied.localRangeLabel,
          isRecurring: op.isRecurring,
          recurringScope: effectiveRecurringScope,
          sendUpdates: effectiveSendUpdates,
          attendeesCount: op.attendees.length,
        });
      } else if (op.kind === 'set_reminders') {
        if (!targetEventId) {
          throw new Error('Missing target event ID for reminder update.');
        }
        const url = new URL(
          `https://www.googleapis.com/calendar/v3/calendars/${targetCalendarId}/events/${encodeURIComponent(targetEventId)}`
        );
        url.searchParams.set('sendUpdates', 'none');
        const res = await params.apiFetch({
          url: url.toString(),
          method: 'PATCH',
          requiredScopes: CALENDAR_WRITE_SCOPES,
          body: {
            reminders: op.reminders,
          },
        });
        const updated = (await res.json()) as RawGoogleCalendarEvent;
        reminderUpdatedCount += 1;
        const remSummary = describeReminderConfig(op.reminders);
        const applied: CalendarAppliedChangeRecord = {
          opId: op.opId,
          kind: 'set_reminders',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: updated.id || targetEventId,
          title: updated.summary || op.proposedTitle,
          startIso: op.currentStartIso,
          endIso: op.currentEndIso,
          localRangeLabel: op.currentLocalRangeLabel,
          attendeesNotified: 0,
          sendUpdates: 'none',
          recurringScope: effectiveRecurringScope,
          isRecurring: op.isRecurring,
          reminderSummary: remSummary,
          htmlLink: updated.htmlLink,
        };
        appliedChanges.push(applied);
        await recordCalendarAuditLog({
          uid: params.uid,
          workflowId: params.workflowId,
          workflowName: params.workflowName,
          executionId: params.executionId,
          opId: op.opId,
          idempotencyKey: op.idempotencyKey,
          kind: 'set_reminders',
          status: 'applied',
          calendarId: op.calendarId,
          calendarName: op.calendarName,
          timeZone: op.timeZone,
          eventId: applied.eventId,
          title: applied.title,
          startIso: applied.startIso,
          endIso: applied.endIso,
          localRangeLabel: applied.localRangeLabel,
          isRecurring: op.isRecurring,
          recurringScope: effectiveRecurringScope,
          sendUpdates: 'none',
          attendeesCount: op.attendees.length,
          reminderSummary: remSummary,
          htmlLink: updated.htmlLink,
        });
      }
    } catch (err) {
      failedCount += 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      appliedChanges.push({
        opId: op.opId,
        kind: op.kind,
        status: 'failed',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        ...(op.targetEventId ? { eventId: op.targetEventId } : {}),
        title: op.proposedTitle,
        startIso,
        endIso,
        localRangeLabel,
        attendeesNotified: 0,
        sendUpdates: effectiveSendUpdates,
        recurringScope: effectiveRecurringScope,
        isRecurring: op.isRecurring,
        error: errMsg,
      });
      await recordCalendarAuditLog({
        uid: params.uid,
        workflowId: params.workflowId,
        workflowName: params.workflowName,
        executionId: params.executionId,
        opId: op.opId,
        idempotencyKey: op.idempotencyKey,
        kind: op.kind,
        status: 'failed',
        calendarId: op.calendarId,
        calendarName: op.calendarName,
        timeZone: op.timeZone,
        eventId: op.targetEventId,
        title: op.proposedTitle,
        startIso,
        endIso,
        localRangeLabel,
        isRecurring: op.isRecurring,
        recurringScope: effectiveRecurringScope,
        sendUpdates: effectiveSendUpdates,
        attendeesCount: op.attendees.length,
        error: errMsg,
      });
    }
  }

  const parts: string[] = [];
  if (createdCount > 0) parts.push(`created ${createdCount} event(s)`);
  if (updatedCount > 0) parts.push(`updated ${updatedCount} event(s)`);
  if (cancelledCount > 0) parts.push(`cancelled ${cancelledCount} event(s)`);
  if (reminderUpdatedCount > 0) {
    parts.push(`updated reminders on ${reminderUpdatedCount} event(s)`);
  }
  if (skippedCount > 0) parts.push(`skipped ${skippedCount}`);
  if (failedCount > 0) parts.push(`${failedCount} failed`);

  return {
    calendarId: params.preview.calendarId,
    calendarName: params.preview.calendarName,
    ...(params.preview.calendarAccountEmail
      ? { calendarAccountEmail: params.preview.calendarAccountEmail }
      : {}),
    timeZone: params.preview.timeZone,
    operationKind: params.preview.operationKind,
    eventsReadCount: params.preview.upcomingEvents.length,
    upcomingMeetingsCount: params.preview.upcomingEvents.length,
    conflictCount: params.preview.conflicts.length,
    suggestedSlotCount: params.preview.suggestedSlots.length,
    createdCount,
    updatedCount,
    cancelledCount,
    reminderUpdatedCount,
    skippedCount,
    failedCount,
    attendeesNotifiedCount,
    availabilityChecked: true,
    summary:
      parts.length > 0
        ? `Calendar automation (${params.preview.timeZone}): ${parts.join(', ')}.`
        : `Checked ${params.preview.upcomingEvents.length} event(s) in ${params.preview.calendarName} (${params.preview.timeZone}).`,
    appliedChanges,
    upcomingEvents: params.preview.upcomingEvents,
    conflicts: params.preview.conflicts,
    suggestedSlots: params.preview.suggestedSlots,
    ...(params.preview.availability
      ? { availability: params.preview.availability }
      : {}),
    ...(params.preview.emailSchedulingRequest
      ? { emailSchedulingRequest: params.preview.emailSchedulingRequest }
      : {}),
    ...(params.preview.clarificationNeeded
      ? { clarificationNeeded: params.preview.clarificationNeeded }
      : {}),
    ...(params.preview.clarificationPrompt
      ? { clarificationPrompt: params.preview.clarificationPrompt }
      : {}),
    ...(params.preview.replyDraft
      ? { replyDraft: params.preview.replyDraft }
      : {}),
    ...(params.preview.eventConfirmed
      ? { eventConfirmed: params.preview.eventConfirmed }
      : {}),
    generatedAtMs: Date.now(),
  };
}
