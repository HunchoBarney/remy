import type { Tool } from "@openai/agents";
import { type Direct, FINAL, object, type Turn, jsonTool } from "./shared.ts";
import { narrowed } from "../app-tools.ts";

const ISO = { type: "string", description: "ISO 8601 with offset." };
/** The most events one press of an email's “Add to calendar” adds: an itinerary's legs, never a list the email asks for. */
const MAIL_WRITES = 4;

/** An hour after `start`, for an event nobody gave an end. */
function hourAfter(start: unknown): string | undefined {
  const ms = Date.parse(String(start ?? ""));
  return Number.isNaN(ms) ? undefined : new Date(ms + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const ACTIONS = { events: "calendar_events", add: "new_event", move: "move_event", delete: "delete_event" };

/** The person's calendar: read, add, move and delete events. `offered`: the only node tools this Mac runs, for typed Chat. */
export function calendarTool(direct: Direct, turn: Turn, offered?: readonly string[]): Tool {
  const { actions, description } = narrowed(ACTIONS, [
    "The person's calendar.",
    "events: the events between from and to; with neither, the rest of today (\"what's on my calendar\", \"my next meeting\", \"tomorrow\", \"this week\"). query keeps only events whose title, location or notes contain it. Each event has an id.",
    "add: a new event with title, start and end in the default calendar. Take the end from what he or the source said (\"for an hour\", \"2 to 3\"); when nothing says, leave end off and it lasts an hour.",
    "For a calendar offer opened from an email, his press of the offer's button is his yes: add the event without asking him again.",
    "move: event id to a new start (and end; without one it keeps its length). If it has guests the Mac asks the person first.",
    "delete: event id; for a repeating event only that occurrence. The Mac asks the person first, so don't ask yourself.",
  ], offered);
  return jsonTool({
    name: "calendar",
    description,
    parameters: object({
      action: { type: "string", enum: actions },
      id: { type: "string" }, title: { type: "string" }, query: { type: "string" },
      from: ISO, to: ISO, start: ISO, end: ISO,
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: ({ action, ...args }) => {
      const mail = turn.mailScope;
      if (mail?.app === "outlook" && action !== "events") return "This Outlook offer is a preview. The calendar destination can't be verified here. No event was saved.";
      if (mail && action !== "events" && !(action === "add" && mail.kind === "calendar")) return "That calendar change isn't available from an email offer.";
      switch (action) {
        case "add": {
          const event = { title: args.title, start: args.start, end: args.end ?? hourAfter(args.start) };
          const step = `Adding ${args.title} to Calendar`;
          if (mail && [event.start, event.end].some((time) => !Number.isFinite(Date.parse(String(time))))) return "Ask for the missing date or time before setting up the event.";
          if (mail && ++turn.mailWrites > MAIL_WRITES) return "That's all the events one email offer can add.";
          return direct("new_event", mail ? event : { ...event, final: args.final }, step);
        }
        case "move": return direct("move_event", args, "Moving the event");
        case "delete": return direct("delete_event", args, "Deleting the event");
        default: return direct("calendar_events", args, "Reading your calendar");
      }
    },
  });
}
