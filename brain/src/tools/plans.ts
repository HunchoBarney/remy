import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, type Turn } from "../agent.ts";
import { type ActivityItem, type Calendar, type GoogleCalendarRoute, instant, nextDay, Refusal, REMY, startOfDay } from "../calendar.ts";
import { unknownOutcome } from "../apps.ts";
import type { Execute } from "../feed.ts";
import type { Tasks } from "../tasks.ts";

/** What the voice tools need from the home: its calendar and tasks, its connected apps, and how a change reaches the window. */
export interface Plans {
  calendar: Calendar;
  tasks: Tasks;
  cloud(calendar?: boolean): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute }>;
  timeZone: string;
  changed(item: ActivityItem, what: "calendar" | "tasks"): void;
  /** An add the app refused, or never answered (`unsure`). */
  failed?(what: "calendar" | "tasks", title: unknown, unsure: boolean): void;
}

const HOUR = 60 * 60 * 1000;
const WHEN = { type: "string", description: "ISO 8601 with offset, or a bare date (YYYY-MM-DD) for a whole day." };
const BARE = /^\d{4}-\d{2}-\d{2}$/;
/** An instant as the Mac node reads it: ISO 8601 to the second, since its date parser refuses milliseconds. */
const seconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * add_event and add_task: Remy's own calendar and list, or the person's connected calendar and task apps. Neither invites or tells anyone.
 * `mac` runs the Mac's own tools: with no calendar app connected, an event goes to the Mac's Calendar instead of Remy's (KAR-319).
 */
export function planTools(plans: Plans, turn: Turn, mac?: Direct): Tool[] {
  const write = async (step: string, what: "calendar" | "tasks", { title, final }: { title?: unknown; final?: unknown }, made: () => Promise<ActivityItem | string>): Promise<string> => {
    try {
      turn.abort.signal.throwIfAborted();
      turn.onTool?.(step, final === true);
      const item = await made();
      if (typeof item === "string") return item;
      plans.changed(item, what);
      turn.actions.push(`${step}: done`);
      if (final === true) turn.finalText = `${item.text}.`;
      return `${item.text}.`;
    } catch (error) {
      if (turn.abort.signal.aborted) throw error;
      turn.uncertain ||= unknownOutcome(error);
      if (!(error instanceof Refusal)) plans.failed?.(what, title, unknownOutcome(error));
      console.error(JSON.stringify({ event: "plan_tool_failed", step, error: error instanceof Error ? error.name : "error" }));
      return error instanceof Refusal ? `Not done: ${error.message}` : "Failed: the app didn't take it.";
    }
  };
  return [
    tool({
      name: "add_event",
      description: turn.node.appOnly
        ? "Put an event on the person's connected Google or Outlook calendar, or else Remy's own calendar. It never invites or notifies anyone."
        : "Put an event on the person's calendar: their connected Google or Outlook calendar, or else the Mac's Calendar (Remy's own calendar on a device without one). Use it for \"put X on my calendar\" unless they name the Mac's Calendar app or an iCloud calendar (then use calendar's add). It never invites or notifies anyone, and an event already there isn't added twice.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" }, start: WHEN,
          end: { type: "string", description: "ISO 8601 with offset; leave it off for an hour. For a whole-day event, the last day (YYYY-MM-DD)." },
          place: { type: "string" }, notes: { type: "string" },
          calendar: { type: "string", description: "Only when the person names a calendar, such as \"work\"." },
          final: FINAL,
        },
        required: ["title", "start"],
        additionalProperties: false,
      } as any,
      strict: false,
      execute: (args: any) => write("add_event", "calendar", args, async () => {
        const allDay = BARE.test(String(args.start ?? ""));
        const start = instant(args.start, plans.timeZone);
        const end = allDay ? startOfDay(nextDay(String(args.end || args.start).slice(0, 10)), plans.timeZone) : args.end ? instant(args.end, plans.timeZone) : start + HOUR;
        const { apps, run, google } = await plans.cloud(true);
        const calendar = await plans.calendar.target(apps, run, String(args.calendar ?? ""), google);
        turn.abort.signal.throwIfAborted();
        if (mac && calendar === REMY && !args.calendar) {
          return mac("new_event", {
            title: args.title, start: seconds(start), end: seconds(end), ...(allDay ? { all_day: true } : {}),
            ...(args.place ? { place: args.place } : {}), ...(args.notes ? { notes: args.notes } : {}), final: args.final,
          }, `Adding ${args.title} to Calendar`);
        }
        const event = { calendar, title: args.title, start, end, ...(allDay ? { all_day: true } : {}), place: args.place, notes: args.notes };
        if (calendar === REMY && turn.canDispatch?.() === false) return "Stopped before adding the event.";
        return plans.calendar.create(apps, run, event, plans.timeZone, true, google);
      }),
    }),
    tool({
      name: "add_task",
      description: "Add a to-do to the person's task list: their connected Todoist, Google Tasks or Asana, or Remy's own list when none is connected. Use it for \"add X to my to-do list\" or \"put X on my tasks\"; a reminder that should alert them at a time stays with reminders.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" }, due: WHEN, notes: { type: "string" },
          list: { type: "string", description: "Only when the person names a list, such as \"groceries\"." },
          final: FINAL,
        },
        required: ["title"],
        additionalProperties: false,
      } as any,
      strict: false,
      execute: (args: any) => write("add_task", "tasks", args, async () => {
        const { apps, run } = await plans.cloud();
        const list = await plans.tasks.target(apps, run, String(args.list ?? ""));
        turn.abort.signal.throwIfAborted();
        const due = args.due ? { due: instant(args.due, plans.timeZone), ...(BARE.test(String(args.due)) ? { due_all_day: true } : {}) } : {};
        if (list === REMY && turn.canDispatch?.() === false) return "Stopped before adding the task.";
        return plans.tasks.create(apps, run, { list, title: args.title, notes: args.notes, ...due }, plans.timeZone);
      }),
    }),
  ];
}
