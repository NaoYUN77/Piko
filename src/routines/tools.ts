import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { toolText, toolFailure as failureResult, toolAttempt } from "../tool-results.js";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { stringEnum } from "../schema-helpers.js";
import {
  RoutineError,
  WEEKDAYS,
  type RoutineDelivery,
  type RoutineMode,
  type RoutineSchedule,
  type RoutineView,
  type RoutinesConfig,
  type Weekday,
} from "./protocol.js";
import { describeSchedule, parseSchedule } from "./schedule.js";
import type { SqliteRoutineStore } from "./store.js";
import { assertTimeZone } from "./time.js";

const MAX_TITLE_CHARS = 120;
const MAX_BRIEF_CHARS = 4_000;
const MAX_TEXT_CHARS = 2_000;

const MODES = ["agent", "notify"] as const satisfies readonly RoutineMode[];
const DELIVERIES = ["always", "report"] as const satisfies readonly RoutineDelivery[];

export type RoutineToolOptions = {
  readonly store: SqliteRoutineStore;
  readonly config: RoutinesConfig;
  readonly chatId: string;
  readonly now?: () => Date;
};

export type CreateRoutineArgs = {
  readonly title: string;
  readonly kind: "once" | "daily" | "weekly" | "every";
  readonly run_at?: string;
  readonly at?: string;
  readonly days?: readonly Weekday[];
  readonly every_minutes?: number;
  readonly timezone?: string;
  readonly mode?: RoutineMode;
  readonly brief?: string;
  readonly text?: string;
  readonly delivery?: RoutineDelivery;
  readonly from?: string;
  readonly to?: string;
};

function toolFailure(error: unknown): ToolExecutionResult {
  const code = error instanceof RoutineError ? error.code : "ROUTINE_STORE_ERROR";
  const message = error instanceof RoutineError ? error.message : "the routine store could not complete the operation";
  return failureResult("Routine operation failed", code, message);
}

const attempt = (fn: () => Promise<ToolExecutionResult> | ToolExecutionResult) => toolAttempt(toolFailure, fn);

function visible(view: RoutineView): string {
  const last = view.schedule.lastRunAt === null ? "never" : view.schedule.lastRunAt;
  const error = view.lastError === null ? "" : ` | last error ${view.lastError}`;
  return `#${view.id} | ${view.title} | ${view.status} | ${view.mode}/${view.delivery}`
    + ` | ${describeSchedule(view.schedule.spec, view.timezone)} | next ${view.schedule.nextDueAt}`
    + ` | last ${last}${error}`;
}

export function createRoutineFromArgs(
  store: SqliteRoutineStore,
  config: RoutinesConfig,
  chatId: string,
  args: CreateRoutineArgs,
  now: Date,
): RoutineView {
  const title = args.title.trim();
  if (title === "") throw new RoutineError("ROUTINE_INVALID_TITLE", "title must not be empty");
  const mode: RoutineMode = args.mode ?? (args.brief !== undefined ? "agent" : "notify");
  if (mode === "agent" && (args.brief === undefined || args.brief.trim() === "")) {
    throw new RoutineError("ROUTINE_MISSING_BRIEF", "an agent routine needs a brief");
  }
  if (mode === "notify" && (args.text === undefined || args.text.trim() === "")) {
    throw new RoutineError("ROUTINE_MISSING_TEXT", "a notify routine needs text");
  }
  const delivery: RoutineDelivery = args.delivery ?? "always";
  if (delivery === "report" && mode !== "agent") {
    throw new RoutineError("ROUTINE_INVALID_SCHEDULE", "delivery=report only applies to agent routines");
  }
  const timezone = args.timezone?.trim() || config.timezone;
  try {
    assertTimeZone(timezone);
  } catch {
    throw new RoutineError("ROUTINE_INVALID_TIMEZONE", "timezone must be a valid IANA time zone name");
  }
  const schedule: RoutineSchedule = parseSchedule({
    kind: args.kind,
    ...(args.run_at === undefined ? {} : { runAt: args.run_at }),
    ...(args.at === undefined ? {} : { at: args.at }),
    ...(args.days === undefined ? {} : { days: args.days }),
    ...(args.every_minutes === undefined ? {} : { everyMinutes: args.every_minutes }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.to === undefined ? {} : { to: args.to }),
  }, mode === "agent" ? config.minIntervalMinutes : 1, now);
  if (store.countActive(chatId) >= config.maxPerOwner) {
    throw new RoutineError("ROUTINE_LIMIT_EXCEEDED", `at most ${config.maxPerOwner} routines are allowed`);
  }
  return store.create({
    chatId,
    title,
    timezone,
    mode,
    ...(args.brief === undefined ? {} : { brief: args.brief }),
    ...(args.text === undefined ? {} : { text: args.text }),
    delivery,
    schedule,
    now,
  });
}

export function createRoutinesExtension(options: RoutineToolOptions): Extension {
  const { store, config, chatId } = options;
  const now = options.now ?? (() => new Date());

  function owned(id: number): RoutineView {
    const view = store.get(id);
    if (view === undefined || view.chatId !== chatId) {
      throw new RoutineError("ROUTINE_NOT_FOUND", `routine ${id} was not found`);
    }
    return view;
  }

  const create = defineTool({
    name: "routine_create",
    description:
      "Create a scheduled task that the host automatically executes on time without the owner saying anything. "
      + "ALWAYS use routine_create with mode='agent' whenever the owner wants you to DO work at a future time (search, fetch news, write a briefing, run tools, inspect websites) and send the generated result: "
      + "use kind='once' with run_at (ISO 8601 instant with explicit offset or Z) for one-time future tasks (e.g. 'in 2 minutes generate a briefing' or 'tomorrow 08:00 fetch news', no minimum interval), "
      + `or kind='daily' (at), kind='weekly' (days + at), or kind='every' (every_minutes, at least ${config.minIntervalMinutes}m for agent runs) for recurring tasks. `
      + "Use reminder_create ONLY for plain static text reminders to the owner (reminder_create NEVER runs the agent or tools). "
      + "mode=agent runs the assistant with the brief and delivers its output; mode=notify sends text as-is with no model call. "
      + "delivery=report suppresses an agent run that answered NO_REPORT. "
      + "The owner's chat and the routine's own conversation are fixed by the host and are not parameters.",
    parameters: obj({
      title: str({ minLength: 1, maxLength: MAX_TITLE_CHARS, description: "Short name shown in routine_list" }),
      kind: stringEnum(["once", "daily", "weekly", "every"]),
      run_at: opt(str({ description: "ISO 8601 instant with explicit offset or Z, e.g. 2026-12-06T21:30:00+08:00 (required for kind=once)" })),
      at: opt(str({ description: "Local wall-clock time HH:MM, for daily and weekly" })),
      days: opt(arr(stringEnum(WEEKDAYS), { maxItems: 7, description: "Weekdays for a weekly routine, e.g. mon,wed,fri" })),
      every_minutes: opt(int({ minimum: 1, maximum: 10_080, description: "Interval for kind=every" })),
      timezone: opt(str({ maxLength: 64, description: "IANA zone; defaults to the host's configured zone" })),
      mode: opt(stringEnum(MODES)),
      brief: opt(str({ minLength: 1, maxLength: MAX_BRIEF_CHARS, description: "What the agent should do on each run (agent mode)" })),
      text: opt(str({ minLength: 1, maxLength: MAX_TEXT_CHARS, description: "Message to send as-is (notify mode); supports {{date}}, {{time}}, {{title}}" })),
      delivery: opt(stringEnum(DELIVERIES)),
      from: opt(str({ description: "Optional window start HH:MM for kind=every" })),
      to: opt(str({ description: "Optional window end HH:MM for kind=every" })),
    }),
    replay: "unsafe",
    execute: async (args) => attempt(() => {
      const view = createRoutineFromArgs(store, config, chatId, args, now());
      return toolText(
        `Routine #${view.id} created: ${view.mode}/${view.delivery}, ${describeSchedule(view.schedule.spec, view.timezone)}. Next run ${view.schedule.nextDueAt}.`,
        {
          id: view.id,
          mode: view.mode,
          delivery: view.delivery,
          nextDueAt: view.schedule.nextDueAt,
          timezone: view.timezone,
        },
      );
    }),
  });

  const list = defineTool({
    name: "routine_list",
    description: "List this conversation's standing tasks with status, schedule, next run, last run and the last error.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => attempt(() => {
      const views = store.list(chatId);
      if (views.length === 0) return toolText("No standing tasks.", { count: 0 });
      return toolText(views.map(visible).join("\n"), { count: views.length });
    }),
  });

  const pause = defineTool({
    name: "routine_pause",
    description:
      "Pause one standing task by id, or every active task with all=true. A paused task keeps its schedule; "
      + "when resumed, a slot missed by more than six hours is skipped rather than replayed.",
    parameters: obj({
      id: opt(int({ minimum: 1 })),
      all: opt(bool({ description: "Pause every active standing task in this conversation" })),
    }),
    replay: "unsafe",
    execute: async (args) => attempt(() => {
      if (args.all === true) {
        const changed = store.setStatusAll(chatId, ["active"], "paused");
        return toolText(`Paused ${changed} standing task(s).`, { paused: changed });
      }
      if (args.id === undefined) throw new RoutineError("ROUTINE_NOT_FOUND", "give an id or all=true");
      const view = store.setStatus(owned(args.id).id, "paused");
      return toolText(`Routine #${view.id} is ${view.status}.`, { id: view.id, status: view.status });
    }),
  });

  const resume = defineTool({
    name: "routine_resume",
    description: "Resume one paused standing task by id, or every paused one with all=true.",
    parameters: obj({
      id: opt(int({ minimum: 1 })),
      all: opt(bool({ description: "Resume every paused standing task in this conversation" })),
    }),
    replay: "unsafe",
    execute: async (args) => attempt(() => {
      if (args.all === true) {
        const changed = store.setStatusAll(chatId, ["paused"], "active");
        return toolText(`Resumed ${changed} standing task(s).`, { resumed: changed });
      }
      if (args.id === undefined) throw new RoutineError("ROUTINE_NOT_FOUND", "give an id or all=true");
      const view = store.setStatus(owned(args.id).id, "active");
      return toolText(`Routine #${view.id} is ${view.status}.`, { id: view.id, status: view.status });
    }),
  });

  const remove = defineTool({
    name: "routine_delete",
    description: "Delete a standing task by id. Its run history goes with it; a new task starts a new conversation.",
    parameters: obj({ id: int({ minimum: 1 }) }),
    replay: "unsafe",
    execute: async (args) => attempt(() => {
      const view = owned(args.id);
      store.delete(view.id);
      return toolText(`Routine #${view.id} deleted.`, { id: view.id });
    }),
  });

  const runNow = defineTool({
    name: "routine_run_now",
    description: "Queue one immediate run of a standing task, as if its scheduled time had arrived. It runs within seconds.",
    parameters: obj({ id: int({ minimum: 1 }) }),
    replay: "unsafe",
    execute: async (args) => attempt(() => {
      const view = owned(args.id);
      if (config.paused) throw new RoutineError("ROUTINE_PAUSED", "all standing tasks are paused by the host");
      if (view.status !== "active") {
        throw new RoutineError("ROUTINE_PAUSED", `routine ${view.id} is ${view.status}; resume it first`);
      }
      const run = store.enqueueManual(view.id, now());
      return toolText(`Routine #${view.id} queued for an immediate run (run ${run.id}).`, { id: view.id, run: run.id });
    }),
  });

  return defineExtension({ name: "routines", tools: [create, list, pause, resume, remove, runNow] });
}
