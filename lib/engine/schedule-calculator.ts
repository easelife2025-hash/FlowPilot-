import type {
  ExecutionScheduleSpec,
  StructuredWorkflowSpec,
} from '@/lib/automations/planner-types';
import {
  SCHEDULE_MODES,
  type ScheduleMode,
} from '@/lib/automations/workflow-catalogue';
import type {
  CustomIntervalUnit,
  CustomScheduleKind,
  ExecutionScheduleConfig,
} from './schedule-types';

export const COMMON_IANA_TIMEZONES = [
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
  'UTC',
] as const;

const WEEKDAY_SHORT_NAMES = [
  'Sun',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
] as const;

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

export function isValidIanaTimeZone(timezone: unknown): timezone is string {
  if (typeof timezone !== 'string') return false;
  const trimmed = timezone.trim();
  if (!trimmed || trimmed.length > 80) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function normalizeIanaTimeZone(
  timezone: unknown,
  fallback = 'UTC'
): string {
  if (isValidIanaTimeZone(timezone)) {
    return timezone.trim();
  }
  return isValidIanaTimeZone(fallback) ? fallback : 'UTC';
}

export function detectBrowserTimeZone(fallback = 'America/Los_Angeles'): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidIanaTimeZone(resolved)) return resolved;
  } catch {
    // Ignore environments where resolvedOptions throws
  }
  return fallback;
}

export interface ZonedDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  weekday: number; // 0=Sun..6=Sat
  dateKey: string; // YYYY-MM-DD
}

export function getZonedDateParts(
  utcMs: number,
  timezone: string
): ZonedDateParts {
  const safeTz = normalizeIanaTimeZone(timezone);
  const d = new Date(utcMs);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  });
  const parts = fmt.formatToParts(d);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const year = Number(map.get('year'));
  const month = Number(map.get('month'));
  const day = Number(map.get('day'));
  const rawHour = Number(map.get('hour'));
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const minute = Number(map.get('minute'));
  const wdRaw = (map.get('weekday') || '').slice(0, 3).toLowerCase();
  const weekday = DOW_ALIASES[wdRaw] ?? d.getUTCDay();

  return {
    year,
    month,
    day,
    hour,
    minute: Number.isFinite(minute) ? minute : 0,
    weekday,
    dateKey: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number
): { year: number; month: number; day: number; weekday: number } {
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
    weekday: dt.getUTCDay(),
  };
}

/**
 * Converts a local wall-clock timestamp in `timezone` into a UTC epoch millisecond
 * using iterative timezone-offset convergence (DST-safe).
 */
export function zonedWallClockToUtcMs(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timezone: string
): number {
  const safeTz = normalizeIanaTimeZone(timezone);
  const targetAsUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    0,
    0
  );

  let guess = targetAsUtc;
  for (let i = 0; i < 4; i += 1) {
    const actual = getZonedDateParts(guess, safeTz);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      0,
      0
    );
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }

  // Handle spring-forward DST gap where wall clock time does not exist:
  // ensure result is at least on the intended local day.
  const finalParts = getZonedDateParts(guess, safeTz);
  if (
    finalParts.year === wall.year &&
    finalParts.month === wall.month &&
    finalParts.day === wall.day
  ) {
    return guess;
  }
  const actualAsUtc = Date.UTC(
    finalParts.year,
    finalParts.month - 1,
    finalParts.day,
    finalParts.hour,
    finalParts.minute,
    0,
    0
  );
  if (actualAsUtc < targetAsUtc) {
    return guess + (targetAsUtc - actualAsUtc);
  }
  return guess;
}

export function parseTimeOfDay(raw: unknown): {
  hour: number;
  minute: number;
  formatted: string;
} | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(trimmed);
  if (!match) return null;

  let hour = Number.parseInt(match[1], 10);
  const minute = match[2] ? Number.parseInt(match[2], 10) : 0;
  const meridiem = match[3];
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
  }
  if (hour < 0 || hour > 23) return null;

  return {
    hour,
    minute,
    formatted: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function parseRunAtIsoInTimeZone(
  raw: unknown,
  timezone: string
): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // If string explicitly ends with Z or numeric offset (+HH:MM / -HH:MM), parse exact instant
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }

  // Otherwise treat YYYY-MM-DDTHH:mm (from <input type="datetime-local">) as wall-clock in user's timezone
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(
    trimmed
  );
  if (!localMatch) {
    const fallbackMs = Date.parse(trimmed);
    return Number.isFinite(fallbackMs) ? fallbackMs : null;
  }

  const year = Number.parseInt(localMatch[1], 10);
  const month = Number.parseInt(localMatch[2], 10);
  const day = Number.parseInt(localMatch[3], 10);
  const hour = Number.parseInt(localMatch[4], 10);
  const minute = Number.parseInt(localMatch[5], 10);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }

  return zonedWallClockToUtcMs({ year, month, day, hour, minute }, timezone);
}

export function formatUtcMsToLocalInputValue(
  utcMs: number,
  timezone: string
): string {
  const parts = getZonedDateParts(utcMs, timezone);
  return `${parts.dateKey}T${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

export interface ParsedCronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseCronTokenValue(
  token: string,
  min: number,
  max: number,
  aliases?: Record<string, number>
): number | null {
  const lower = token.trim().toLowerCase();
  if (aliases && lower in aliases) {
    return aliases[lower];
  }
  if (!/^\d+$/.test(lower)) return null;
  const num = Number.parseInt(lower, 10);
  if (!Number.isFinite(num)) return null;
  // In standard cron, Sunday can be 0 or 7
  if (max === 6 && num === 7) return 0;
  if (num < min || num > max) return null;
  return num;
}

function parseCronField(
  fieldRaw: string,
  min: number,
  max: number,
  aliases?: Record<string, number>
): { values: Set<number>; isWildcard: boolean } | null {
  const trimmed = fieldRaw.trim();
  if (!trimmed) return null;
  const isWildcard = trimmed === '*';
  const values = new Set<number>();

  for (const segment of trimmed.split(',')) {
    const cleanSeg = segment.trim();
    if (!cleanSeg) return null;

    const slashParts = cleanSeg.split('/');
    if (slashParts.length > 2) return null;

    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) return null;
      step = Number.parseInt(slashParts[1], 10);
      if (!Number.isFinite(step) || step < 1 || step > max - min + 1) {
        return null;
      }
    }

    const rangePart = slashParts[0];
    let start = min;
    let end = max;

    if (rangePart !== '*') {
      const dashParts = rangePart.split('-');
      if (dashParts.length > 2) return null;
      if (dashParts.length === 1) {
        const single = parseCronTokenValue(dashParts[0], min, max, aliases);
        if (single === null) return null;
        start = single;
        end = slashParts.length === 2 ? max : single;
      } else {
        const a = parseCronTokenValue(dashParts[0], min, max, aliases);
        const b = parseCronTokenValue(dashParts[1], min, max, aliases);
        if (a === null || b === null || a > b) return null;
        start = a;
        end = b;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }

  return values.size > 0 ? { values, isWildcard } : null;
}

export function parseCronExpression(expr: unknown): {
  ok: true;
  normalized: string;
  fields: ParsedCronFields;
} | {
  ok: false;
  error: string;
} {
  if (typeof expr !== 'string') {
    return { ok: false, error: 'Enter a 5-field cron expression.' };
  }
  const tokens = expr.trim().split(/\s+/);
  if (tokens.length !== 5) {
    return {
      ok: false,
      error:
        'Cron expression must have 5 fields: minute hour day-of-month month day-of-week (e.g. "0 9 * * 1-5").',
    };
  }

  const minRes = parseCronField(tokens[0], 0, 59);
  const hourRes = parseCronField(tokens[1], 0, 23);
  const domRes = parseCronField(tokens[2], 1, 31);
  const monRes = parseCronField(tokens[3], 1, 12, MONTH_ALIASES);
  const dowRes = parseCronField(tokens[4], 0, 6, DOW_ALIASES);

  if (!minRes) return { ok: false, error: 'Invalid cron minute field (0–59).' };
  if (!hourRes) return { ok: false, error: 'Invalid cron hour field (0–23).' };
  if (!domRes) {
    return { ok: false, error: 'Invalid cron day-of-month field (1–31).' };
  }
  if (!monRes) return { ok: false, error: 'Invalid cron month field (1–12).' };
  if (!dowRes) {
    return { ok: false, error: 'Invalid cron day-of-week field (0–6).' };
  }

  return {
    ok: true,
    normalized: tokens.join(' '),
    fields: {
      minutes: minRes.values,
      hours: hourRes.values,
      daysOfMonth: domRes.values,
      months: monRes.values,
      daysOfWeek: dowRes.values,
      domWildcard: domRes.isWildcard,
      dowWildcard: dowRes.isWildcard,
    },
  };
}

function cronMatchesDate(
  fields: ParsedCronFields,
  month: number,
  day: number,
  weekday: number
): boolean {
  if (!fields.months.has(month)) return false;
  if (fields.domWildcard && fields.dowWildcard) return true;
  if (fields.domWildcard) return fields.daysOfWeek.has(weekday);
  if (fields.dowWildcard) return fields.daysOfMonth.has(day);
  // Standard Vixie cron: if both DOM and DOW are restricted, either match triggers
  return fields.daysOfMonth.has(day) || fields.daysOfWeek.has(weekday);
}

export function normalizeScheduleConfig(
  raw: Partial<ExecutionScheduleConfig> | undefined,
  fallbackTimezone = 'UTC'
): ExecutionScheduleConfig {
  const mode: ScheduleMode =
    typeof raw?.mode === 'string' &&
    (SCHEDULE_MODES as readonly string[]).includes(raw.mode)
      ? (raw.mode as ScheduleMode)
      : 'event_driven';

  const timezone = normalizeIanaTimeZone(raw?.timezone, fallbackTimezone);
  const parsedTime = parseTimeOfDay(raw?.timeOfDay);
  const timeOfDay = parsedTime?.formatted ?? '09:00';

  const minuteOfHour =
    typeof raw?.minuteOfHour === 'number' && Number.isFinite(raw.minuteOfHour)
      ? Math.max(0, Math.min(59, Math.round(raw.minuteOfHour)))
      : 0;

  const daysOfWeek = Array.isArray(raw?.daysOfWeek)
    ? Array.from(
        new Set(
          raw.daysOfWeek
            .map((d) => Number(d))
            .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        )
      ).sort((a, b) => a - b)
    : [];

  const dayOfMonth =
    typeof raw?.dayOfMonth === 'number' && Number.isFinite(raw.dayOfMonth)
      ? Math.max(1, Math.min(31, Math.round(raw.dayOfMonth)))
      : 1;

  const customKind: CustomScheduleKind =
    raw?.customKind === 'days_of_week' || raw?.customKind === 'cron'
      ? raw.customKind
      : 'interval';

  const intervalUnit: CustomIntervalUnit =
    raw?.intervalUnit === 'minutes' || raw?.intervalUnit === 'days'
      ? raw.intervalUnit
      : 'hours';

  const intervalValueRaw =
    typeof raw?.intervalValue === 'number' && Number.isFinite(raw.intervalValue)
      ? Math.round(raw.intervalValue)
      : intervalUnit === 'minutes'
        ? 30
        : 4;
  const intervalValue = Math.max(1, Math.min(365, intervalValueRaw));

  const out: ExecutionScheduleConfig = {
    mode,
    timezone,
  };

  if (mode === 'once') {
    if (typeof raw?.runAtIso === 'string' && raw.runAtIso.trim()) {
      out.runAtIso = raw.runAtIso.trim().slice(0, 40);
    }
  } else if (mode === 'hourly') {
    out.minuteOfHour = minuteOfHour;
  } else if (mode === 'daily' || mode === 'weekdays') {
    out.timeOfDay = timeOfDay;
  } else if (mode === 'weekly') {
    out.timeOfDay = timeOfDay;
    out.daysOfWeek = daysOfWeek.length > 0 ? daysOfWeek : [1];
  } else if (mode === 'monthly') {
    out.timeOfDay = timeOfDay;
    out.dayOfMonth = dayOfMonth;
  } else if (mode === 'custom') {
    out.customKind = customKind;
    if (customKind === 'interval') {
      out.intervalValue = intervalValue;
      out.intervalUnit = intervalUnit;
      if (intervalUnit === 'days') {
        out.timeOfDay = timeOfDay;
      }
    } else if (customKind === 'days_of_week') {
      out.daysOfWeek = daysOfWeek.length > 0 ? daysOfWeek : [1, 3, 5];
      out.timeOfDay = timeOfDay;
    } else if (customKind === 'cron') {
      out.cronExpression =
        typeof raw?.cronExpression === 'string' && raw.cronExpression.trim()
          ? raw.cronExpression.trim().slice(0, 64)
          : '0 9 * * 1-5';
    }
  }

  return out;
}

export function validateScheduleConfig(
  raw: Partial<ExecutionScheduleConfig>,
  options?: { allowPastOnceMs?: boolean; nowMs?: number }
): { ok: true; config: ExecutionScheduleConfig } | { ok: false; error: string } {
  if (!isValidIanaTimeZone(raw.timezone)) {
    return { ok: false, error: 'Choose a valid IANA time zone (e.g. America/Los_Angeles).' };
  }

  if (
    typeof raw.mode !== 'string' ||
    !(SCHEDULE_MODES as readonly string[]).includes(raw.mode)
  ) {
    return { ok: false, error: 'Choose a valid schedule mode.' };
  }

  const normalized = normalizeScheduleConfig(raw, raw.timezone);
  const nowMs = options?.nowMs ?? Date.now();

  if (normalized.mode === 'once') {
    const runAtMs = parseRunAtIsoInTimeZone(
      normalized.runAtIso,
      normalized.timezone
    );
    if (runAtMs === null) {
      return {
        ok: false,
        error: 'Choose a valid date and time for this one-time schedule.',
      };
    }
    if (!options?.allowPastOnceMs && runAtMs <= nowMs - 60_000) {
      return {
        ok: false,
        error: 'The scheduled one-time date and time must be in the future.',
      };
    }
  }

  if (normalized.mode === 'hourly') {
    const min = normalized.minuteOfHour ?? 0;
    if (!Number.isInteger(min) || min < 0 || min > 59) {
      return {
        ok: false,
        error: 'Choose an hourly minute offset between 0 and 59.',
      };
    }
  }

  if (
    normalized.mode === 'daily' ||
    normalized.mode === 'weekdays' ||
    normalized.mode === 'weekly' ||
    normalized.mode === 'monthly'
  ) {
    if (!parseTimeOfDay(normalized.timeOfDay)) {
      return { ok: false, error: 'Enter a valid local run time (HH:MM).' };
    }
  }

  if (
    normalized.mode === 'weekly' &&
    (!normalized.daysOfWeek || normalized.daysOfWeek.length === 0)
  ) {
    return {
      ok: false,
      error: 'Select at least one day of the week for a weekly schedule.',
    };
  }

  if (normalized.mode === 'monthly') {
    const dom = normalized.dayOfMonth ?? 1;
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) {
      return {
        ok: false,
        error: 'Choose a day of the month between 1 and 31.',
      };
    }
  }

  if (normalized.mode === 'custom') {
    if (normalized.customKind === 'interval') {
      const val = normalized.intervalValue ?? 0;
      const unit = normalized.intervalUnit ?? 'hours';
      if (!Number.isInteger(val) || val < 1) {
        return { ok: false, error: 'Repeat interval must be at least 1.' };
      }
      if (unit === 'minutes' && val < 5) {
        return {
          ok: false,
          error: 'Custom minute intervals must be at least 5 minutes.',
        };
      }
      if (unit === 'days' && !parseTimeOfDay(normalized.timeOfDay)) {
        return { ok: false, error: 'Enter a valid local run time (HH:MM).' };
      }
    } else if (normalized.customKind === 'days_of_week') {
      if (!normalized.daysOfWeek || normalized.daysOfWeek.length === 0) {
        return {
          ok: false,
          error: 'Select at least one weekday for your custom schedule.',
        };
      }
      if (!parseTimeOfDay(normalized.timeOfDay)) {
        return { ok: false, error: 'Enter a valid local run time (HH:MM).' };
      }
    } else if (normalized.customKind === 'cron') {
      const parsedCron = parseCronExpression(normalized.cronExpression);
      if (!parsedCron.ok) {
        return { ok: false, error: parsedCron.error };
      }
      const preview = computeNextRunAtMs(normalized, nowMs);
      if (preview === null) {
        return {
          ok: false,
          error: 'Cron expression has no valid upcoming run within the next 4 years.',
        };
      }
    }
  }

  return { ok: true, config: normalized };
}

/**
 * Computes the next scheduled UTC execution timestamp strictly after `fromMs`
 * (or the exact scheduled instant for mode === 'once').
 * Returns `null` for `event_driven` or impossible schedules.
 */
export function computeNextRunAtMs(
  rawConfig: ExecutionScheduleConfig,
  fromMs = Date.now()
): number | null {
  const config = normalizeScheduleConfig(rawConfig, rawConfig.timezone);
  const tz = config.timezone;

  if (config.mode === 'event_driven') {
    return null;
  }

  if (config.mode === 'once') {
    return parseRunAtIsoInTimeZone(config.runAtIso, tz);
  }

  if (config.mode === 'hourly') {
    const targetMinute = config.minuteOfHour ?? 0;
    const baseParts = getZonedDateParts(fromMs, tz);
    // Test current hour first, then advance hour by hour up to 4 hours (covers DST folds)
    const startUtcHourFloor = zonedWallClockToUtcMs(
      {
        year: baseParts.year,
        month: baseParts.month,
        day: baseParts.day,
        hour: baseParts.hour,
        minute: 0,
      },
      tz
    );
    for (let hOffset = 0; hOffset <= 4; hOffset += 1) {
      const candidateParts = getZonedDateParts(
        startUtcHourFloor + hOffset * 3_600_000,
        tz
      );
      const candidateMs = zonedWallClockToUtcMs(
        {
          year: candidateParts.year,
          month: candidateParts.month,
          day: candidateParts.day,
          hour: candidateParts.hour,
          minute: targetMinute,
        },
        tz
      );
      if (candidateMs > fromMs) {
        return candidateMs;
      }
    }
    return fromMs + 3_600_000;
  }

  const timeParsed = parseTimeOfDay(config.timeOfDay) ?? {
    hour: 9,
    minute: 0,
    formatted: '09:00',
  };

  if (config.mode === 'daily') {
    const startParts = getZonedDateParts(fromMs, tz);
    for (let d = 0; d <= 3; d += 1) {
      const date = addCalendarDays(startParts.year, startParts.month, startParts.day, d);
      const candidateMs = zonedWallClockToUtcMs(
        {
          year: date.year,
          month: date.month,
          day: date.day,
          hour: timeParsed.hour,
          minute: timeParsed.minute,
        },
        tz
      );
      if (candidateMs > fromMs) return candidateMs;
    }
    return null;
  }

  if (
    config.mode === 'weekdays' ||
    config.mode === 'weekly' ||
    (config.mode === 'custom' && config.customKind === 'days_of_week')
  ) {
    const allowedWeekdays = new Set(
      config.mode === 'weekdays'
        ? [1, 2, 3, 4, 5]
        : config.daysOfWeek && config.daysOfWeek.length > 0
          ? config.daysOfWeek
          : [1]
    );
    const startParts = getZonedDateParts(fromMs, tz);
    for (let d = 0; d <= 14; d += 1) {
      const date = addCalendarDays(startParts.year, startParts.month, startParts.day, d);
      if (!allowedWeekdays.has(date.weekday)) continue;
      const candidateMs = zonedWallClockToUtcMs(
        {
          year: date.year,
          month: date.month,
          day: date.day,
          hour: timeParsed.hour,
          minute: timeParsed.minute,
        },
        tz
      );
      if (candidateMs > fromMs) return candidateMs;
    }
    return null;
  }

  if (config.mode === 'monthly') {
    const requestedDom = Math.max(1, Math.min(31, config.dayOfMonth ?? 1));
    const startParts = getZonedDateParts(fromMs, tz);
    for (let mOffset = 0; mOffset <= 14; mOffset += 1) {
      const totalMonths = startParts.year * 12 + (startParts.month - 1) + mOffset;
      const targetYear = Math.floor(totalMonths / 12);
      const targetMonth = (totalMonths % 12) + 1;
      const clampedDay = Math.min(
        requestedDom,
        daysInMonth(targetYear, targetMonth)
      );
      const candidateMs = zonedWallClockToUtcMs(
        {
          year: targetYear,
          month: targetMonth,
          day: clampedDay,
          hour: timeParsed.hour,
          minute: timeParsed.minute,
        },
        tz
      );
      if (candidateMs > fromMs) return candidateMs;
    }
    return null;
  }

  if (config.mode === 'custom') {
    if (config.customKind === 'interval') {
      const val = Math.max(1, config.intervalValue ?? 1);
      const unit = config.intervalUnit ?? 'hours';
      if (unit === 'minutes') {
        const stepMs = val * 60_000;
        const minuteFloor = Math.floor(fromMs / 60_000) * 60_000;
        return minuteFloor + stepMs;
      }
      if (unit === 'hours') {
        const stepMs = val * 3_600_000;
        const minuteFloor = Math.floor(fromMs / 60_000) * 60_000;
        return minuteFloor + stepMs;
      }
      // Every N days at configured local time
      const startParts = getZonedDateParts(fromMs, tz);
      const todayCandidate = zonedWallClockToUtcMs(
        {
          year: startParts.year,
          month: startParts.month,
          day: startParts.day,
          hour: timeParsed.hour,
          minute: timeParsed.minute,
        },
        tz
      );
      if (todayCandidate > fromMs && val === 1) {
        return todayCandidate;
      }
      const nextDate = addCalendarDays(
        startParts.year,
        startParts.month,
        startParts.day,
        val
      );
      return zonedWallClockToUtcMs(
        {
          year: nextDate.year,
          month: nextDate.month,
          day: nextDate.day,
          hour: timeParsed.hour,
          minute: timeParsed.minute,
        },
        tz
      );
    }

    if (config.customKind === 'cron') {
      const parsed = parseCronExpression(config.cronExpression);
      if (!parsed.ok) return null;
      const sortedHours = Array.from(parsed.fields.hours).sort((a, b) => a - b);
      const sortedMinutes = Array.from(parsed.fields.minutes).sort(
        (a, b) => a - b
      );
      const startParts = getZonedDateParts(fromMs, tz);
      const maxDays = 366 * 4;

      for (let d = 0; d <= maxDays; d += 1) {
        const date = addCalendarDays(
          startParts.year,
          startParts.month,
          startParts.day,
          d
        );
        if (
          !cronMatchesDate(
            parsed.fields,
            date.month,
            date.day,
            date.weekday
          )
        ) {
          continue;
        }
        for (const h of sortedHours) {
          if (d === 0 && h < startParts.hour - 1) continue;
          for (const m of sortedMinutes) {
            const candidateMs = zonedWallClockToUtcMs(
              {
                year: date.year,
                month: date.month,
                day: date.day,
                hour: h,
                minute: m,
              },
              tz
            );
            if (candidateMs > fromMs) {
              return candidateMs;
            }
          }
        }
      }
      return null;
    }
  }

  return null;
}

export function computeScheduledSlotKey(
  rawConfig: ExecutionScheduleConfig,
  scheduledForMs: number
): string {
  const config = normalizeScheduleConfig(rawConfig, rawConfig.timezone);
  const tzSlug = config.timezone.replace(/[^a-zA-Z0-9_-]/g, '_');
  const parts = getZonedDateParts(scheduledForMs, config.timezone);
  const hh = String(parts.hour).padStart(2, '0');
  const mm = String(parts.minute).padStart(2, '0');

  if (config.mode === 'custom' && config.customKind === 'interval') {
    const unit = config.intervalUnit ?? 'hours';
    if (unit === 'minutes' || unit === 'hours') {
      const utcIsoMin = new Date(scheduledForMs).toISOString().slice(0, 16);
      return `custom_interval:${utcIsoMin}`;
    }
  }

  return `${config.mode}:${parts.dateKey}T${hh}:${mm}@${tzSlug}`;
}

export function formatTimeDisplay12Or24(timeOfDay: string): string {
  const parsed = parseTimeOfDay(timeOfDay);
  if (!parsed) return timeOfDay;
  const h12 = parsed.hour % 12 === 0 ? 12 : parsed.hour % 12;
  const ampm = parsed.hour < 12 ? 'AM' : 'PM';
  return `${h12}:${String(parsed.minute).padStart(2, '0')} ${ampm}`;
}

function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export function formatScheduledDateTime(
  ms: number | null | undefined,
  timezone?: string
): string {
  if (!ms || !Number.isFinite(ms)) return 'Not scheduled';
  const safeTz = normalizeIanaTimeZone(timezone, 'UTC');
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function buildExecutionScheduleSpecFromConfig(
  rawConfig: ExecutionScheduleConfig
): ExecutionScheduleSpec {
  const config = normalizeScheduleConfig(rawConfig, rawConfig.timezone);
  const timeDisplay = formatTimeDisplay12Or24(config.timeOfDay ?? '09:00');
  const tz = config.timezone;

  let intervalLabel = 'When triggered';
  let frequencySummary =
    'Runs automatically when matching workspace activity arrives (or when run manually).';

  switch (config.mode) {
    case 'event_driven':
      intervalLabel = 'When triggered';
      frequencySummary =
        'Runs automatically right when matching Gmail, Drive, Sheets, or Calendar events arrive.';
      break;
    case 'once': {
      const targetMs = parseRunAtIsoInTimeZone(config.runAtIso, tz);
      intervalLabel = targetMs
        ? `Once (${formatScheduledDateTime(targetMs, tz)})`
        : 'Run once';
      frequencySummary = targetMs
        ? `Runs once on ${formatScheduledDateTime(targetMs, tz)} (${tz}).`
        : `Runs once at your chosen date and time (${tz}).`;
      break;
    }
    case 'hourly': {
      const min = String(config.minuteOfHour ?? 0).padStart(2, '0');
      intervalLabel = `Every hour (:${min})`;
      frequencySummary = `Runs every hour at :${min} past the hour (${tz}).`;
      break;
    }
    case 'daily':
      intervalLabel = `Daily (${timeDisplay})`;
      frequencySummary = `Runs every day at ${timeDisplay} (${tz}).`;
      break;
    case 'weekdays':
      intervalLabel = `Weekdays (${timeDisplay})`;
      frequencySummary = `Runs Monday through Friday at ${timeDisplay} (${tz}).`;
      break;
    case 'weekly': {
      const names = (config.daysOfWeek ?? [1])
        .map((d) => WEEKDAY_SHORT_NAMES[d] ?? 'Mon')
        .join(', ');
      intervalLabel = `Weekly (${names} ${timeDisplay})`;
      frequencySummary = `Runs weekly on ${names} at ${timeDisplay} (${tz}).`;
      break;
    }
    case 'monthly': {
      const ord = formatOrdinal(config.dayOfMonth ?? 1);
      intervalLabel = `Monthly (${ord} ${timeDisplay})`;
      frequencySummary = `Runs monthly on the ${ord} at ${timeDisplay} (${tz}).`;
      break;
    }
    case 'custom': {
      if (config.customKind === 'interval') {
        const val = config.intervalValue ?? 4;
        const unit = config.intervalUnit ?? 'hours';
        const unitSingular = unit.replace(/s$/, '');
        const unitLabel = val === 1 ? unitSingular : unit;
        intervalLabel = `Every ${val} ${unitLabel}`;
        frequencySummary =
          unit === 'days'
            ? `Runs every ${val} ${unitLabel} at ${timeDisplay} (${tz}).`
            : `Runs every ${val} ${unitLabel} (${tz}).`;
      } else if (config.customKind === 'days_of_week') {
        const names = (config.daysOfWeek ?? [1, 3, 5])
          .map((d) => WEEKDAY_SHORT_NAMES[d] ?? 'Mon')
          .join(', ');
        intervalLabel = `Custom (${names} ${timeDisplay})`;
        frequencySummary = `Runs on ${names} at ${timeDisplay} (${tz}).`;
      } else {
        const expr = config.cronExpression || '0 9 * * 1-5';
        intervalLabel = `Cron (${expr})`;
        frequencySummary = `Runs on cron schedule "${expr}" (${tz}).`;
      }
      break;
    }
  }

  return {
    mode: config.mode,
    intervalLabel: intervalLabel.slice(0, 80),
    frequencySummary: frequencySummary.slice(0, 180),
    timezone: config.timezone,
    ...(config.timeOfDay ? { timeOfDay: config.timeOfDay } : {}),
    ...(config.runAtIso ? { runAtIso: config.runAtIso } : {}),
    ...(typeof config.minuteOfHour === 'number'
      ? { minuteOfHour: config.minuteOfHour }
      : {}),
    ...(config.daysOfWeek ? { daysOfWeek: config.daysOfWeek } : {}),
    ...(typeof config.dayOfMonth === 'number'
      ? { dayOfMonth: config.dayOfMonth }
      : {}),
    ...(config.customKind ? { customKind: config.customKind } : {}),
    ...(typeof config.intervalValue === 'number'
      ? { intervalValue: config.intervalValue }
      : {}),
    ...(config.intervalUnit ? { intervalUnit: config.intervalUnit } : {}),
    ...(config.cronExpression ? { cronExpression: config.cronExpression } : {}),
  };
}

export function extractScheduleConfigFromSpec(
  spec: Pick<StructuredWorkflowSpec, 'executionSchedule' | 'triggerConfig'>,
  fallbackTimezone = 'UTC'
): ExecutionScheduleConfig {
  const es = spec.executionSchedule;
  const tc = spec.triggerConfig ?? {};

  const tcTz =
    typeof tc.timeZone === 'string'
      ? tc.timeZone
      : typeof tc.timezoneHint === 'string'
        ? tc.timezoneHint
        : undefined;

  const tcDays = Array.isArray(tc.daysOfWeek)
    ? tc.daysOfWeek.map((d) => Number(d)).filter((d) => Number.isInteger(d))
    : typeof tc.daysOfWeek === 'string'
      ? tc.daysOfWeek
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((d) => Number.isInteger(d))
      : undefined;

  const modeCandidate =
    es?.mode ??
    (typeof tc.scheduleMode === 'string'
      ? (tc.scheduleMode as ScheduleMode)
      : typeof tc.cadence === 'string'
        ? (tc.cadence as ScheduleMode)
        : 'event_driven');

  return normalizeScheduleConfig(
    {
      mode: modeCandidate,
      timezone: es?.timezone ?? tcTz ?? fallbackTimezone,
      timeOfDay:
        es?.timeOfDay ??
        (typeof tc.timeOfDay === 'string' ? tc.timeOfDay : undefined),
      runAtIso:
        es?.runAtIso ??
        (typeof tc.runAtIso === 'string' ? tc.runAtIso : undefined),
      minuteOfHour:
        typeof es?.minuteOfHour === 'number'
          ? es.minuteOfHour
          : typeof tc.minuteOfHour === 'number'
            ? tc.minuteOfHour
            : undefined,
      daysOfWeek: es?.daysOfWeek ?? tcDays,
      dayOfMonth:
        typeof es?.dayOfMonth === 'number'
          ? es.dayOfMonth
          : typeof tc.dayOfMonth === 'number'
            ? tc.dayOfMonth
            : undefined,
      customKind: es?.customKind,
      intervalValue:
        typeof es?.intervalValue === 'number'
          ? es.intervalValue
          : typeof tc.intervalValue === 'number'
            ? tc.intervalValue
            : undefined,
      intervalUnit:
        es?.intervalUnit ??
        (typeof tc.intervalUnit === 'string'
          ? (tc.intervalUnit as CustomIntervalUnit)
          : undefined),
      cronExpression:
        es?.cronExpression ??
        (typeof tc.cronExpression === 'string' ? tc.cronExpression : undefined),
    },
    fallbackTimezone
  );
}
