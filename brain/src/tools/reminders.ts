import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object } from "../agent.ts";

/** The person's Reminders, and timers on the Mac. */
export function remindersTool(direct: Direct): Tool {
  return tool({
    name: "reminders",
    description: [
      "Reminders and timers.",
      "list: the open reminders with due dates, list name and an id (list keeps one list, by name).",
      "add: a reminder with title, optional due (ISO 8601 with offset, which also alerts then) and list (default list without one).",
      "complete: mark reminder id done.",
      "set_timer: \"set a timer for 10 minutes\" is seconds: 600, optional label like \"pasta\"; the Mac shows a notification with a sound when it ends.",
      "timers: the running timers with time left and an id.",
      "cancel_timer: timer id, or \"all\".",
    ].join(" "),
    parameters: object({
      action: { type: "string", enum: ["list", "add", "complete", "set_timer", "timers", "cancel_timer"] },
      id: { type: "string" }, title: { type: "string" }, due: { type: "string" }, list: { type: "string" },
      seconds: { type: "integer" }, label: { type: "string" }, final: FINAL,
    }, ["action"]),
    strict: false,
    execute: ({ action, ...args }: any) => {
      switch (action) {
        case "add": return direct("add_reminder", args, `Adding ${args.title} to Reminders`);
        case "complete": return direct("complete_reminder", args, "Completing the reminder");
        case "set_timer": return direct("set_timer", args, "Setting a timer");
        case "timers": return direct("timers", args, "Checking your timers");
        case "cancel_timer": return direct("cancel_timer", args, "Cancelling the timer");
        default: return direct("reminders", args, "Reading your reminders");
      }
    },
  });
}
