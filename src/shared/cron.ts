/**
 * Five field cron (minute hour day-of-month month day-of-week), read in an
 * IANA time zone. Supports *, numbers, a-b ranges, lists and /step. Day of
 * week is 0-7 (0 and 7 are Sunday). When both day fields are restricted a
 * day matches either one, as in Vixie cron.
 */

export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

const FIELDS: Array<{ name: string; min: number; max: number }> = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

const MONTH_NAMES = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export class CronError extends Error {}

function parseValue(raw: string, field: number): number {
  const lower = raw.toLowerCase();
  if (field === 3 && MONTH_NAMES.includes(lower)) {
    return MONTH_NAMES.indexOf(lower) + 1;
  }
  if (field === 4 && DAY_NAMES.includes(lower)) return DAY_NAMES.indexOf(lower);
  if (!/^\d+$/.test(raw)) {
    throw new CronError(
      `"${raw}" is not a number in the ${FIELDS[field].name}`,
    );
  }
  const value = Number(raw);
  const { min, max, name } = FIELDS[field];
  if (value < min || value > max) {
    throw new CronError(`${name} must be ${min} to ${max}, got ${value}`);
  }
  return value;
}

function parseField(text: string, field: number): Set<number> {
  const { min, max } = FIELDS[field];
  const out = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) throw new CronError(`Empty item in the ${FIELDS[field].name}`);
    const [range, stepText, extra] = part.split("/");
    if (extra !== undefined) throw new CronError(`Bad step in "${part}"`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw new CronError(`Bad step in "${part}"`);
      }
      step = Number(stepText);
    }
    let start: number;
    let end: number;
    if (range === "*") {
      start = min;
      end = field === 4 ? 6 : max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-");
      start = parseValue(a, field);
      end = parseValue(b, field);
      if (end < start) throw new CronError(`Range "${range}" runs backwards`);
    } else {
      start = parseValue(range, field);
      end = stepText !== undefined ? (field === 4 ? 6 : max) : start;
    }
    for (let v = start; v <= end; v += step) out.add(field === 4 ? v % 7 : v);
  }
  return out;
}

export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "") {
    throw new CronError(
      "A cron schedule has five fields: minute hour day month weekday",
    );
  }
  return {
    minutes: parseField(parts[0], 0),
    hours: parseField(parts[1], 1),
    days: parseField(parts[2], 2),
    months: parseField(parts[3], 3),
    weekdays: parseField(parts[4], 4),
    dayRestricted: parts[2] !== "*",
    weekdayRestricted: parts[4] !== "*",
  };
}

/** Null when the expression is valid, else the problem. */
export function cronError(expression: string): string | null {
  try {
    parseCron(expression);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export interface ZonedParts {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Wall clock fields of `date` in `timeZone`. */
export function zonedParts(date: Date, timeZone: string): ZonedParts {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      minute: "numeric",
      hour: "numeric",
      day: "numeric",
      month: "numeric",
      weekday: "short",
    });
    formatters.set(timeZone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(date)) parts[part.type] = part.value;
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour) % 24,
    day: Number(parts.day),
    month: Number(parts.month),
    weekday: DAY_NAMES.indexOf(parts.weekday.toLowerCase().slice(0, 3)),
  };
}

function dayMatches(spec: CronSpec, p: ZonedParts): boolean {
  if (!spec.months.has(p.month)) return false;
  const dom = spec.days.has(p.day);
  const dow = spec.weekdays.has(p.weekday);
  if (spec.dayRestricted && spec.weekdayRestricted) return dom || dow;
  return dom && dow;
}

export function cronMatches(
  spec: CronSpec,
  date: Date,
  timeZone: string,
): boolean {
  const p = zonedParts(date, timeZone);
  return (
    spec.minutes.has(p.minute) && spec.hours.has(p.hour) && dayMatches(spec, p)
  );
}

/**
 * The first minute after `from` the schedule fires, or null when none comes
 * within about a year (like "0 0 31 2 *").
 */
export function nextCronRun(
  expression: string,
  from: Date,
  timeZone = "UTC",
): Date | null {
  const spec = parseCron(expression);
  const t = new Date(from.getTime());
  t.setUTCSeconds(0, 0);
  t.setTime(t.getTime() + 60_000);
  const limit = from.getTime() + 370 * 24 * 3600_000;
  while (t.getTime() <= limit) {
    const p = zonedParts(t, timeZone);
    if (!dayMatches(spec, p) || !spec.hours.has(p.hour)) {
      // Jump to the start of the next hour; zones are whole or half hours,
      // and a 15 minute walk at worst keeps us exact.
      const step = 60 - p.minute;
      t.setTime(t.getTime() + Math.max(1, step) * 60_000);
      continue;
    }
    if (spec.minutes.has(p.minute)) return t;
    t.setTime(t.getTime() + 60_000);
  }
  return null;
}

/** Cron for the simple presets in the job editor. */
export function presetCron(
  preset: "daily" | "weekly",
  time: string,
  weekday = 0,
): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) throw new CronError("Use a time like 02:30");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new CronError("Use a time like 02:30");
  if (preset === "daily") return `${minute} ${hour} * * *`;
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new CronError("Pick a day of the week");
  }
  return `${minute} ${hour} * * ${weekday}`;
}

/** Reads a cron back into a preset, for the editor. */
export function cronToPreset(cron: string): {
  preset: "none" | "daily" | "weekly" | "custom";
  time: string;
  weekday: number;
} {
  const trimmed = cron.trim();
  if (!trimmed) return { preset: "none", time: "02:00", weekday: 0 };
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6])$/.exec(trimmed);
  if (m && Number(m[1]) < 60 && Number(m[2]) < 24) {
    const time = `${m[2].padStart(2, "0")}:${m[1].padStart(2, "0")}`;
    return m[3] === "*"
      ? { preset: "daily", time, weekday: 0 }
      : { preset: "weekly", time, weekday: Number(m[3]) };
  }
  return { preset: "custom", time: "02:00", weekday: 0 };
}
