import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object } from "../agent.ts";

const ISO = { type: "string", description: "ISO 8601 with offset." };

/** The person's calendar: read, add, move and delete events. */
export function calendarTool(direct: Direct): Tool {
  return tool({
    name: "calendar",
    description: [
      "The person's calendar.",
      "events: the events between from and to; with neither, the rest of today (\"what's on my calendar\", \"my next meeting\", \"tomorrow\", \"this week\"). query keeps only events whose title, location or notes contain it. Each event has an id.",
      "add: a new event with title, start and end in the default calendar.",
      "move: event id to a new start (and end; without one it keeps its length). If it has guests the Mac asks the person first.",
      "delete: event id; for a repeating event only that occurrence. The Mac asks the person first, so don't ask yourself.",
    ].join(" "),
    parameters: object({
      action: { type: "string", enum: ["events", "add", "move", "delete"] },
      id: { type: "string" }, title: { type: "string" }, query: { type: "string" },
      from: ISO, to: ISO, start: ISO, end: ISO, final: FINAL,
    }, ["action"]),
    strict: false,
    execute: ({ action, ...args }: any) => {
      switch (action) {
        case "add": return direct("new_event", args, `Adding ${args.title} to Calendar`);
        case "move": return direct("move_event", args, "Moving the event");
        case "delete": return direct("delete_event", args, "Deleting the event");
        default: return direct("calendar_events", args, "Reading your calendar");
      }
    },
  });
}
