import type { Weekday } from '../schemas/config.js';

export function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: Weekday;
}

export function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const map = new Map<string, string>();
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') {
      map.set(part.type, part.value);
    }
  }

  return {
    year: Number(map.get('year')),
    month: Number(map.get('month')),
    day: Number(map.get('day')),
    hour: Number(map.get('hour')),
    minute: Number(map.get('minute')),
    second: Number(map.get('second')),
    weekday: map.get('weekday') as Weekday,
  };
}

/**
 * Computes the UTC ISO timestamp corresponding to 00:00:00 today in `timeZone`.
 * Two-pass offset resolution handles DST transitions accurately.
 */
export function getStartOfDayUtcIso(timeZone: string, now: Date = new Date()): string {
  const p = getZonedParts(now, timeZone);
  const targetWallMs = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);

  let utcMs = targetWallMs;
  for (let i = 0; i < 2; i++) {
    const measured = getZonedParts(new Date(utcMs), timeZone);
    const measuredWallMs = Date.UTC(
      measured.year,
      measured.month - 1,
      measured.day,
      measured.hour,
      measured.minute,
      measured.second
    );
    utcMs += targetWallMs - measuredWallMs;
  }

  return new Date(utcMs).toISOString();
}

export function isWithinSendWindow(
  timeZone: string,
  window: { days: Weekday[]; startHour: number; endHour: number },
  now: Date = new Date()
): boolean {
  const parts = getZonedParts(now, timeZone);
  if (!window.days.includes(parts.weekday)) {
    return false;
  }
  return parts.hour >= window.startHour && parts.hour < window.endHour;
}

/**
 * Adds N business days (Mon-Fri) in the given timezone using whole calendar days.
 */
export function addBusinessDays(fromDate: Date, businessDays: number, timeZone = 'UTC'): Date {
  const cursor = new Date(fromDate.getTime());
  let remaining = businessDays;

  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const { weekday } = getZonedParts(cursor, timeZone);
    if (weekday !== 'Sat' && weekday !== 'Sun') {
      remaining--;
    }
  }

  return cursor;
}
