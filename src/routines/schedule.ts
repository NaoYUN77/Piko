import { RoutineError, WEEKDAYS, type RoutineSchedule, type Weekday } from "./protocol.js";
import {
  addLocalDays,
  dayOfWeek,
  isValidTimeOfDay,
  localParts,
  minutesOfDay,
  normalizeTimeOfDay,
  timeOfDayParts,
  zonedInstant,
} from "./time.js";

export type ScheduleInput = {
  readonly kind: "once" | "daily" | "weekly" | "every";
  readonly at?: string;
  readonly runAt?: string;
  readonly days?: readonly Weekday[];
  readonly everyMinutes?: number;
  readonly from?: string;
  readonly to?: string;
};

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_ONCE_HORIZON_MS = 366 * 86_400_000;

function parseOnceInstant(raw: string | undefined, now: Date): string {
  const value = (raw ?? "").trim();
  if (value === "" || !ISO_WITH_OFFSET.test(value)) {
    throw new RoutineError(
      "ROUTINE_INVALID_TIME",
      "run_at must be an ISO 8601 instant with an explicit UTC offset or Z (e.g. 2026-12-06T21:30:00+08:00)",
    );
  }
  const due = new Date(value);
  if (Number.isNaN(due.getTime())) {
    throw new RoutineError("ROUTINE_INVALID_TIME", "run_at is not a valid timestamp");
  }
  if (due.getTime() <= now.getTime()) {
    throw new RoutineError("ROUTINE_INVALID_TIME", "run_at must be in the future; call current_time and retry");
  }
  if (due.getTime() - now.getTime() > MAX_ONCE_HORIZON_MS) {
    throw new RoutineError("ROUTINE_INVALID_TIME", "run_at must be within 366 days");
  }
  return due.toISOString();
}

function timeOrThrow(value: string | undefined, what: string): string {
  if (value === undefined || value.trim() === "") {
    throw new RoutineError("ROUTINE_INVALID_TIME", `${what} must be a local time such as 08:00`);
  }
  const normalized = normalizeTimeOfDay(value);
  if (!isValidTimeOfDay(normalized)) {
    throw new RoutineError("ROUTINE_INVALID_TIME", `${what} must be a 24-hour local time such as 08:00`);
  }
  return normalized;
}

export function parseSchedule(input: ScheduleInput, minIntervalMinutes: number, now: Date = new Date()): RoutineSchedule {
  if (input.kind === "once") {
    return { kind: "once", at: parseOnceInstant(input.runAt ?? input.at, now) };
  }
  if (input.kind === "daily") {
    return { kind: "daily", at: timeOrThrow(input.at, "at") };
  }
  if (input.kind === "weekly") {
    if (input.days === undefined || input.days.length === 0) {
      throw new RoutineError("ROUTINE_INVALID_SCHEDULE", "a weekly routine needs at least one day");
    }
    const days: number[] = [];
    for (const day of input.days) {
      const index = WEEKDAYS.indexOf(day);
      if (index < 0) throw new RoutineError("ROUTINE_INVALID_SCHEDULE", `unknown weekday: ${String(day)}`);
      days.push(index);
    }
    return { kind: "weekly", days: [...new Set(days)].sort((a, b) => a - b), at: timeOrThrow(input.at, "at") };
  }
  if (input.kind !== "every") {
    throw new RoutineError("ROUTINE_INVALID_SCHEDULE", "kind must be once, daily, weekly or every");
  }
  const minutes = input.everyMinutes;
  if (minutes === undefined || !Number.isInteger(minutes) || minutes < minIntervalMinutes) {
    throw new RoutineError(
      "ROUTINE_INVALID_INTERVAL",
      `every_minutes must be an integer of at least ${minIntervalMinutes}`,
    );
  }
  if (input.from === undefined && input.to === undefined) {
    return { kind: "every", minutes };
  }
  if (input.from === undefined || input.to === undefined) {
    throw new RoutineError("ROUTINE_INVALID_SCHEDULE", "from and to must be set together");
  }
  const from = timeOrThrow(input.from, "from");
  const to = timeOrThrow(input.to, "to");
  if (minutesOfDay(timeOfDayParts(from)) >= minutesOfDay(timeOfDayParts(to))) {
    throw new RoutineError("ROUTINE_INVALID_SCHEDULE", "the window must start before it ends");
  }
  return { kind: "every", minutes, from, to };
}

export function nextOccurrence(schedule: RoutineSchedule, after: Date, timeZone: string): Date {
  if (schedule.kind === "once") return new Date(schedule.at);
  if (schedule.kind === "every") return nextEvery(schedule, after, timeZone);
  const now = localParts(after, timeZone);
  const clock = timeOfDayParts(schedule.at);
  const days = schedule.kind === "weekly" ? schedule.days : undefined;
  for (let offset = 0; offset <= 8; offset += 1) {
    const date = addLocalDays(now, offset);
    if (days !== undefined && !days.includes(dayOfWeek(date))) continue;
    const candidate = zonedInstant({ ...date, ...clock }, timeZone);
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  throw new RoutineError("ROUTINE_INVALID_SCHEDULE", "the schedule produced no next occurrence");
}

function nextEvery(
  schedule: Extract<RoutineSchedule, { kind: "every" }>,
  after: Date,
  timeZone: string,
): Date {
  if (schedule.from === undefined || schedule.to === undefined) {
    return new Date(after.getTime() + schedule.minutes * 60_000);
  }
  const from = timeOfDayParts(schedule.from);
  const to = timeOfDayParts(schedule.to);
  const fromMinute = minutesOfDay(from);
  const toMinute = minutesOfDay(to);
  let candidate = new Date(after.getTime() + schedule.minutes * 60_000);
  for (let guard = 0; guard < 5; guard += 1) {
    const parts = localParts(candidate, timeZone);
    const minute = minutesOfDay(parts);
    if (minute >= fromMinute && minute < toMinute) return candidate;
    const date = minute >= toMinute ? addLocalDays(parts, 1) : parts;
    candidate = zonedInstant({ ...date, ...from }, timeZone);
    if (candidate.getTime() > after.getTime()) {
      return candidate;
    }
    const nextDay = zonedInstant({ ...addLocalDays(date, 1), ...from }, timeZone);
    if (nextDay.getTime() > after.getTime()) {
      return nextDay;
    }
    candidate = new Date(nextDay.getTime() + schedule.minutes * 60_000);
  }
  return new Date(after.getTime() + schedule.minutes * 60_000);
}

export function describeSchedule(schedule: RoutineSchedule, timeZone: string): string {
  if (schedule.kind === "once") {
    const p = localParts(new Date(schedule.at), timeZone);
    const pad2 = (n: number) => String(n).padStart(2, "0");
    return `once at ${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)} (${timeZone})`;
  }
  if (schedule.kind === "daily") return `daily at ${schedule.at} (${timeZone})`;
  if (schedule.kind === "weekly") {
    const days = schedule.days.map((day) => WEEKDAYS[day] ?? String(day)).join(",");
    return `weekly on ${days} at ${schedule.at} (${timeZone})`;
  }
  const window = schedule.from === undefined ? "" : ` between ${schedule.from} and ${schedule.to}`;
  return `every ${schedule.minutes} minutes${window} (${timeZone})`;
}
