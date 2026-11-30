import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, macAction, object, type Turn } from "../agent.ts";

const ISO = { type: "string", description: "ISO 8601 with offset." };

/** An hour after `start`, for an event nobody gave an end. */
function hourAfter(start: unknown): string | undefined {
  const ms = Date.parse(String(start ?? ""));
  return Number.isNaN(ms) ? undefined : new Date(ms + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Whether he said when himself ("lunch with Sam at noon", "dentist Tuesday 3pm"), so the event's details are his own words. */
export const dictated = (request: string) =>
  /\d|\b(noon|midnight|morning|afternoon|evening|tonight|today|tomorrow|week|weekend|(mon|tues|wednes|thurs|fri|satur|sun)day)\b/i.test(request);

/** The event as he hears it before it's added: "Add “Q4 deck review” Thu, Dec 3, 2–3 PM to your calendar?" */
export function readBack(event: { title?: unknown; start?: unknown; end?: unknown }, timeZone: string): string {
  const start = new Date(String(event.start ?? ""));
  const end = new Date(String(event.end ?? ""));
  const day = (date: Date) => date.toLocaleDateString("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" });
  const time = (date: Date) => date.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).replace(":00", "");
  const [from, to] = [time(start), time(end)];
  const when = day(start) !== day(end) ? `${day(start)} ${from} to ${day(end)} ${to}`
    : from.slice(-2) === to.slice(-2) ? `${day(start)}, ${from.slice(0, -3)}–${to}` : `${day(start)}, ${from}–${to}`;
  return `Add “${String(event.title ?? "")}” ${when} to your calendar?`;
}

/** The person's calendar: read, add, move and delete events. */
export function calendarTool(direct: Direct, turn: Turn, timeZone: string): Tool {
  return tool({
    name: "calendar",
    description: [
      "The person's calendar.",
      "events: the events between from and to; with neither, the rest of today (\"what's on my calendar\", \"my next meeting\", \"tomorrow\", \"this week\"). query keeps only events whose title, location or notes contain it. Each event has an id.",
      "add: a new event with title, start and end in the default calendar. Take the end from what he or the source said (\"for an hour\", \"2 to 3\"); when nothing says, leave end off and it lasts an hour.",
      "With add, set source when you took the details from somewhere rather than from his words (\"Priya's email\", \"the Slack thread\"): he hears the event read back and says yes once, so don't ask yourself. Leave source off when he dictated it.",
      "move: event id to a new start (and end; without one it keeps its length). If it has guests the Mac asks the person first.",
      "delete: event id; for a repeating event only that occurrence. The Mac asks the person first, so don't ask yourself.",
    ].join(" "),
    parameters: object({
      action: { type: "string", enum: ["events", "add", "move", "delete"] },
      id: { type: "string" }, title: { type: "string" }, query: { type: "string" },
      from: ISO, to: ISO, start: ISO, end: ISO,
      source: { type: "string", description: "For add: where the details came from, when he didn't say them himself." },
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: ({ action, ...args }: any) => {
      const mail = turn.mailScope;
      if (mail && action !== "events" && !(action === "add" && mail.kind === "calendar")) return "That calendar change isn't available from an email offer.";
      switch (action) {
        case "add": {
          const event = { title: args.title, start: args.start, end: args.end ?? hourAfter(args.start) };
          const step = `Adding ${args.title} to Calendar`;
          if (mail && [event.start, event.end].some((time) => !Number.isFinite(Date.parse(String(time))))) return "Ask for the missing date or time before setting up the event.";
          if (mail) return turn.ask(readBack(event, timeZone), macAction("new_event", event, step), "Calendar");
          if ((!args.source && dictated(turn.request)) || Number.isNaN(Date.parse(String(event.end)))) return direct("new_event", { ...event, final: args.final }, step);
          return turn.ask(readBack(event, timeZone), macAction("new_event", event, step), "Calendar");
        }
        case "move": return direct("move_event", args, "Moving the event");
        case "delete": return direct("delete_event", args, "Deleting the event");
        default: return direct("calendar_events", args, "Reading your calendar");
      }
    },
  });
}
