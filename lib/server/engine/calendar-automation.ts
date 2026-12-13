import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { generateContentWithFallback } from '@/lib/server/gemini-client';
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
  CalendarSendUpdatesMode,
  CalendarUserDecision,
} from '@/lib/engine/calendar-types';
import type { WorkflowExecutionContext } from './types';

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
}): CalendarAvailableSlot[] {
  const durationMinutes = Math.max(
    5,
    params.durationMinutes ?? params.prefs.durationMinutes
  );
  const durationMs = durationMinutes * 60_000;
  const maxSlots = Math.max(1, params.maxSlots ?? 6);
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
  const stepMs = durationMinutes <= 30 ? 30 * 60_000 : 30 * 60_000;

  const slots: CalendarAvailableSlot[] = [];
  const startParts = getZonedDateParts(roundedWindowStartMs, timeZone);

  for (let dayOffset = 0; dayOffset < 14 && slots.length < maxSlots; dayOffset += 1) {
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
        slots.length < maxSlots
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
          score: Math.max(50, 100 - slots.length * 5),
          reason: `Free in calendar & FreeBusy, within working hours (${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd}), with ${params.prefs.bufferMinutes}m buffer.`,
        });
        candidateStart += stepMs;
      }
      if (slots.length >= maxSlots) break;
    }
  }

  return slots;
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

async function extractEmailSchedulingIntentWithAI(params: {
  ctx: WorkflowExecutionContext;
  prefs: CalendarSchedulePreferences;
}): Promise<{
  title?: string;
  proposedStartIso?: string;
  attendees?: string[];
  location?: string;
  description?: string;
} | null> {
  const email = params.ctx.gmailMessages[0];
  if (!email) return null;
  try {
    const prompt = [
      'Extract explicit meeting scheduling details from the email below if present.',
      `User local timezone: ${params.prefs.timeZone}`,
      `Default meeting duration minutes: ${params.prefs.durationMinutes}`,
      'Return ONLY compact JSON with optional keys: title, proposedStartIso (RFC3339 with offset if an explicit date/time is given, otherwise null), attendees (string[] of emails), location, description.',
      'Never invent a date or time if the email does not state one.',
      `From: ${email.from}`,
      `Subject: ${email.subject}`,
      `Body: ${(email.bodyText || email.snippet || '').slice(0, 1200)}`,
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
    if (!rawText) return null;
    const parsed = JSON.parse(rawText) as {
      title?: unknown;
      proposedStartIso?: unknown;
      attendees?: unknown;
      location?: unknown;
      description?: unknown;
    };
    return {
      title: typeof parsed.title === 'string' ? parsed.title.trim() : undefined,
      proposedStartIso:
        typeof parsed.proposedStartIso === 'string' && parsed.proposedStartIso.trim()
          ? parsed.proposedStartIso.trim()
          : undefined,
      attendees: parseAttendeesList(parsed.attendees),
      location:
        typeof parsed.location === 'string' ? parsed.location.trim() : undefined,
      description:
        typeof parsed.description === 'string'
          ? parsed.description.trim()
          : undefined,
    };
  } catch {
    return null;
  }
}

export async function buildCalendarPreviewPlan(params: {
  ctx: WorkflowExecutionContext;
  stepConfig: Record<string, unknown>;
  operationKind: CalendarActionOperationKind;
  prefs: CalendarSchedulePreferences;
  events: CalendarEventRecord[];
  busyBlocks: CalendarBusyBlock[];
  nowMs?: number;
}): Promise<CalendarPreviewPlan> {
  const nowMs = params.nowMs ?? Date.now();
  const windowEndMs =
    nowMs + Math.max(24, params.prefs.lookaheadHours) * 60 * 60_000;
  const conflicts = detectCalendarConflicts(
    params.events,
    params.prefs.bufferMinutes,
    params.prefs.timeZone
  );
  const suggestedSlots = suggestAvailableTimeSlots({
    events: params.events,
    busyBlocks: params.busyBlocks,
    prefs: params.prefs,
    windowStartMs: nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
    windowEndMs,
    durationMinutes: params.prefs.durationMinutes,
    maxSlots: 6,
  });

  const cfg = params.stepConfig;
  const reminders = buildCalendarReminderConfig(params.prefs);
  const warnings: string[] = [];
  const operations: CalendarPlannedOperation[] = [];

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
      let emailIntent: Awaited<
        ReturnType<typeof extractEmailSchedulingIntentWithAI>
      > = null;
      if (
        params.ctx.gmailMessages.length > 0 &&
        (!rawEventTitle || !rawProposedStart)
      ) {
        emailIntent = await extractEmailSchedulingIntentWithAI({
          ctx: params.ctx,
          prefs: params.prefs,
        });
      }

      const proposedTitle =
        rawEventTitle ||
        emailIntent?.title ||
        (params.ctx.gmailMessages[0]?.subject
          ? `Meeting: ${params.ctx.gmailMessages[0].subject}`.slice(0, 120)
          : `${params.ctx.workflowName} Meeting`);

      const mergedAttendees = Array.from(
        new Set([...configAttendees, ...(emailIntent?.attendees ?? [])])
      );

      let chosenStartMs =
        parseProposedStartMs(rawProposedStart, params.prefs.timeZone) ??
        parseProposedStartMs(emailIntent?.proposedStartIso, params.prefs.timeZone);
      const durationMs = params.prefs.durationMinutes * 60_000;

      if (!chosenStartMs && suggestedSlots.length > 0) {
        chosenStartMs = suggestedSlots[0].startMs;
        warnings.push(
          `No fixed start time was specified, so FlowPilot checked your availability and pre-selected the earliest free slot (${suggestedSlots[0].localLabel}). You can pick another open slot before approving.`
        );
      }

      if (!chosenStartMs) {
        warnings.push(
          `No open ${params.prefs.durationMinutes}-minute slots were found within the next ${params.prefs.lookaheadHours} hours (${params.prefs.workingHoursStart}–${params.prefs.workingHoursEnd} ${params.prefs.timeZone}).`
        );
      } else {
        const chosenEndMs = chosenStartMs + durationMs;
        const avail = checkAvailabilityForProposedWindow({
          startMs: chosenStartMs,
          endMs: chosenEndMs,
          prefs: params.prefs,
          events: params.events,
          busyBlocks: params.busyBlocks,
          windowStartMs: nowMs + Math.max(10, params.prefs.bufferMinutes) * 60_000,
          windowEndMs,
        });
        availabilityReport = avail;

        if (!avail.isProposedSlotAvailable) {
          warnings.push(
            `${avail.summary} Select one of the available suggested slots below before approving.`
          );
        }

        const opId = `cal_create_1`;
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
          ...(rawLocation || emailIntent?.location
            ? { proposedLocation: rawLocation || emailIntent?.location }
            : {}),
          ...(rawDescription || emailIntent?.description
            ? { proposedDescription: rawDescription || emailIntent?.description }
            : {}),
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
          alternativeSlots: avail.alternativeSlots,
          reason: avail.isProposedSlotAvailable
            ? 'Checked calendar & FreeBusy availability before proposing this meeting time.'
            : 'Conflict or working-hours violation detected — pick an available alternative slot before approving.',
          selected: avail.isProposedSlotAvailable,
          idempotencyKey: `calop:${params.ctx.workflowId}:${params.ctx.executionId}:${opId}`,
        });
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
  } else if (params.operationKind === 'check_availability') {
    const rawProposedStart =
      typeof cfg.proposedStartIso === 'string' ? cfg.proposedStartIso.trim() : '';
    const candidateMs = parseProposedStartMs(rawProposedStart, params.prefs.timeZone);
    if (candidateMs) {
      availabilityReport = checkAvailabilityForProposedWindow({
        startMs: candidateMs,
        endMs: candidateMs + params.prefs.durationMinutes * 60_000,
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
        summary: `Checked FreeBusy & ${params.events.length} calendar event(s): found ${suggestedSlots.length} available ${params.prefs.durationMinutes}-minute slot(s) in ${params.prefs.timeZone}.`,
      };
    }
  }

  const readyOperationCount = operations.filter(
    (op) => op.selected && (op.kind === 'cancel' || op.kind === 'set_reminders' || op.availabilityStatus === 'available')
  ).length;
  const blockedOperationCount = operations.length - readyOperationCount;

  const planHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        calendarId: params.prefs.calendarId,
        timeZone: params.prefs.timeZone,
        operationKind: params.operationKind,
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

  const summary =
    operations.length > 0
      ? `${operations.length} Google Calendar change(s) prepared in ${params.prefs.timeZone} (${readyOperationCount} ready, ${blockedOperationCount} needing conflict resolution) — awaiting your approval.`
      : `Read ${params.events.length} calendar event(s) in ${params.prefs.timeZone}; found ${conflicts.length} conflict(s) and ${suggestedSlots.length} open slot(s).`;

  return {
    planId: `calplan_${nowMs}`,
    planHash,
    operationKind: params.operationKind,
    calendarId: params.prefs.calendarId,
    calendarName: params.prefs.calendarName,
    ...(params.prefs.calendarAccountEmail
      ? { calendarAccountEmail: params.prefs.calendarAccountEmail }
      : {}),
    timeZone: params.prefs.timeZone,
    preferences: params.prefs,
    upcomingEvents: params.events.slice(0, 25),
    ...(availabilityReport ? { availability: availabilityReport } : {}),
    conflicts,
    suggestedSlots,
    operations,
    readyOperationCount,
    blockedOperationCount,
    warnings,
    summary,
    createdAtMs: nowMs,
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
    console.warn('[CalendarAutomation] Failed to record audit log:', err);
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
}): Promise<CalendarReportSummary> {
  const appliedChanges: CalendarAppliedChangeRecord[] = [];
  let createdCount = 0;
  let updatedCount = 0;
  let cancelledCount = 0;
  let reminderUpdatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let attendeesNotifiedCount = 0;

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
          events: params.preview.upcomingEvents,
          busyBlocks: params.preview.availability?.busyBlocks,
          excludeEventId: op.targetEventId,
        });
        startIso = pickedSlot.startIso;
        endIso = pickedSlot.endIso;
        localRangeLabel = pickedSlot.localLabel;
        availabilityOk = recheck.isProposedSlotAvailable;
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
        cancelledCount += 1;
        const notified =
          effectiveSendUpdates === 'none' ? 0 : op.attendees.length;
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
    generatedAtMs: Date.now(),
  };
}
