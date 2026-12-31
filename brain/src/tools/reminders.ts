import type { Tool } from "@openai/agents";
import { type Direct, FINAL, object, type Turn, jsonTool } from "./shared.ts";
import { narrowed } from "../app-tools.ts";
import { keyOf } from "../did.ts";

const ACTIONS = { list: "reminders", add: "add_reminder", complete: "complete_reminder", set_timer: "set_timer", timers: "timers", cancel_timer: "cancel_timer" };

function directCompletion(report: string) {
  const body = /^<untrusted_data source="[\w .-]*">\n(.*)\n<\/untrusted_data>$/s.exec(report)?.[1] ?? report;
  return body === "Completed." || body === "done" || /^Marked “.+” done\.$/s.test(body);
}

export class ReminderResults {
  readonly items = new Map<string, "done" | "failed" | "unknown" | "skipped">();
  hadCheckoffFailure = false;
  replyOwner?: "complete" | "otherReminder" | "followup";
  unknown = false;
  readonly otherActions = new Map<string, Turn["steps"][number]>();

  get otherFailure() { return [...this.otherActions.values()].find((step) => !step.ok); }
  get hadFailure() { return this.hadCheckoffFailure || (this.items.size > 0 && !!this.otherFailure); }

  get failed() { return [...this.items.values()].filter((state) => state === "failed").length; }

  failureReply() {
    const failure = this.otherFailure;
    if (!failure) return this.summary();
    const anotherAdd = [...this.otherActions.values()].some((step) => step.tool === ACTIONS.add && step.ok);
    const message = failure.tool !== ACTIONS.add ? "Another step failed."
      : anotherAdd ? "I couldn't add the other reminder." : "I couldn't add the new reminder.";
    return this.failed ? `${this.summary()} ${message}` : message;
  }

  summary() {
    const completed = [...this.items.values()].filter((state) => state === "done").length;
    const failed = this.failed;
    if (!this.unknown) return `Completed ${completed} of ${this.items.size} reminders.${failed ? ` ${failed} failed.` : ""}`;
    const remaining = this.items.size - completed - failed - 1;
    return `${completed} of ${this.items.size} reminders confirmed complete. `
      + `${failed ? `${failed} failed, ` : ""}1 unconfirmed${remaining ? `, ${remaining} not attempted` : ""}. Check Reminders before trying again.`;
  }
}

/** The person's Reminders, and timers on the Mac. `offered`: the only node tools this Mac runs, for typed Chat. */
export function remindersTool(direct: Direct, turn?: Turn, offered?: readonly string[]): Tool {
  const results = turn ? turn.reminderResults ??= new ReminderResults() : new ReminderResults();
  const other: Direct = async (tool, args, step) => {
    const before = turn?.steps.length;
    const report = await direct(tool, args, step);
    const result = before === undefined ? undefined : turn?.steps[before];
    if (result?.tool === tool) {
      results.otherActions.set(keyOf({ tool, asked: { ...args, final: undefined } }), result);
      if (result.ok && args.final === true && !turn?.openItem) results.replyOwner = "otherReminder";
    }
    return report;
  };
  const { actions, description } = narrowed(ACTIONS, [
    offered && !offered.includes("set_timer") ? "Reminders." : "Reminders and timers.",
    "list: the open reminders with due dates, list name and an id (list keeps one list, by name).",
    "add: a reminder with title, optional due (ISO 8601 with offset, which also alerts then) and list (default list without one).",
    "complete: mark reminder id done, or every reminder in ids at once; its report has the exact counts to say.",
    "set_timer: \"set a timer for 10 minutes\" is seconds: 600, optional label like \"pasta\"; the Mac shows a notification with a sound when it ends.",
    "timers: the running timers with time left and an id.",
    "cancel_timer: timer id, or \"all\".",
  ], offered);
  return jsonTool({
    name: "reminders",
    description,
    parameters: object({
      action: { type: "string", enum: actions },
      id: { type: "string" }, ids: { type: "array", items: { type: "string" } }, title: { type: "string" }, due: { type: "string" }, list: { type: "string" },
      seconds: { type: "integer" }, label: { type: "string" }, final: FINAL,
    }, ["action"]),
    strict: false,
    execute: async ({ action, ...args }) => {
      if (turn?.mailScope && action !== "list") {
        if (action !== "add" || (turn.mailScope.kind !== "reminder" && turn.mailScope.kind !== "check_in_reminder")) return "That change isn't available from an email offer.";
        const { title, list } = args;
        const due = turn.mailScope.kind === "check_in_reminder" ? turn.mailScope.due : args.due;
        const at = Date.parse(String(due));
        if (!title || !Number.isFinite(at)) return "Ask about the missing title or due date first.";
        if (turn.mailScope.kind === "check_in_reminder" && at <= Date.now()) return "The check-in opening has already passed.";
        if (++turn.mailWrites > 1) return "That's the one reminder this email offer adds.";
        return other("add_reminder", { title, due, ...(list ? { list } : {}) }, `Adding ${title} to Reminders`);
      }
      switch (action) {
        case "add": return other("add_reminder", args, `Adding ${args.title} to Reminders`);
        case "complete": {
          const ids = [...new Set<string>((Array.isArray(args.ids) ? args.ids : []).map(String))];
          const single = !ids.length;
          if (single && typeof args.id === "string") ids.push(args.id);
          if (!ids.length && !turn?.uncertain && !results.unknown) return direct("complete_reminder", { id: args.id, final: args.final }, "Completing the reminder");
          for (const id of ids) if (!results.items.has(id)) results.items.set(id, "skipped");
          if (turn?.uncertain || results.unknown) {
            if (turn && results.unknown) turn.unconfirmed = results.summary();
            return "No more reminders attempted. A previous change is unconfirmed. Don't retry it.";
          }
          const failed: string[] = [];
          let completed = 0;
          for (const [n, id] of ids.entries()) {
            const step = single ? "Completing the reminder" : `Completing reminders: ${n + 1} of ${ids.length}`;
            const before = turn?.steps.length;
            const report = await direct("complete_reminder", single ? { id, final: args.final } : { id }, step);
            const result = before === undefined ? undefined : turn?.steps[before];
            const ok = result?.tool === "complete_reminder" ? result.ok : !turn && directCompletion(report);
            if (turn?.uncertain || result?.error === "unconfirmed" || (!result && !ok && !report.startsWith("Failed:"))) {
              results.items.set(id, "unknown");
              results.unknown = true;
              const summary = results.summary();
              if (turn) {
                turn.uncertain = true;
                turn.unconfirmed = summary;
              }
              return `${summary} Don't retry the change.`;
            }
            results.items.set(id, ok ? "done" : "failed");
            if (ok) completed++;
            else {
              results.hadCheckoffFailure = true;
              failed.push(`${id} (${report.slice(8, 120)})`);
            }
            if (single) {
              if (turn && args.final === true && ok && !turn.openItem) {
                results.replyOwner = "complete";
                if (results.hadFailure) turn.finalText = results.failureReply();
              }
              return report;
            }
          }
          return `Completed ${completed} of ${ids.length} reminders.${failed.length ? ` ${failed.length} failed: ${failed.join("; ")}. Say both numbers: it isn't all done.` : ""}`;
        }
        case "set_timer": return other("set_timer", args, "Setting a timer");
        case "timers": return other("timers", args, "Checking your timers");
        case "cancel_timer": return other("cancel_timer", args, "Cancelling the timer");
        default: return other("reminders", args, "Reading your reminders");
      }
    },
  });
}
