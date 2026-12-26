import type { Tool } from "@openai/agents";
import { type Direct, FINAL, macAction, object, type Turn, jsonTool } from "./shared.ts";
import { narrowed } from "../app-tools.ts";

const ACTIONS = { inbox: "mail_inbox", search: "mail_search", read: "mail_read", draft: "mail_draft", reply: "mail_reply", send: "mail_send" };

/** The person's Mail: read, search, drafts, and sending only after their yes. `offered`: the only node tools this Mac runs, for typed Chat. */
export function mailTool(direct: Direct, turn: Turn, offered?: readonly string[]): Tool {
  /** After a draft he wants sent, the Mac's own question to send it is his one yes, and that yes sends this draft. */
  const offer = async (report: string, draft: string | undefined, body: unknown, to?: unknown): Promise<string> => {
    if (!draft || report.startsWith("Failed: ")) return report;
    const send = { draft_id: Number(draft) };
    turn.consentRecipient = typeof to === "string" && to.trim() ? to : undefined;
    turn.consentMailBody = typeof body === "string" && body.trim() ? body : undefined;
    try {
      return await direct("mail_send", send, "Sending the email");
    } catch (error) {
      if (turn.consent) {
        turn.consentAction = macAction("mail_send", send, "Sending the email");
        turn.consentApp = "Mail";
      }
      throw error;
    } finally {
      if (!turn.consent) {
        turn.consentRecipient = undefined;
        turn.consentMailBody = undefined;
      }
    }
  };
  const { actions, description } = narrowed(ACTIONS, [
    "The person's email in Mail, newest first.",
    "inbox: the latest messages (count, default 10; unread_only).",
    "search: inbox messages whose sender or subject contains query.",
    "read: message id, with the rest of its thread; read aloud only what they asked for.",
    "draft: a new email (to: an address, or a person's name the Mac looks up in Contacts; subject, body), opened in Mail. If the Mac asks which person, ask them that.",
    "reply: a reply to message id with body (reply_all for everyone), opened in Mail.",
    "A reply is sent unless he only asked for a draft; set send: true on draft when he asked to send it (\"email Sam that...\"). The Mac then asks him once to send it, so don't ask yourself.",
    "send: send draft_id. The Mac asks the person first with who it goes to and what it says, so don't ask yourself.",
  ], offered);
  return jsonTool({
    name: "mail",
    description,
    parameters: object({
      action: { type: "string", enum: actions },
      id: { type: "integer" }, draft_id: { type: "integer" }, query: { type: "string" },
      count: { type: "integer" }, unread_only: { type: "boolean" },
      to: { type: "string" }, subject: { type: "string" }, body: { type: "string" }, reply_all: { type: "boolean" },
      send: { type: "boolean" },
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: async ({ action, send, ...args }: Record<string, unknown> & { send?: boolean }) => {
      switch (action) {
        case "search": return direct("mail_search", args, `Searching mail for ${args.query}`);
        case "read": return direct("mail_read", args, "Reading the email");
        case "draft": {
          const report = await direct("mail_draft", send ? { ...args, final: undefined } : args, "Drafting an email", !!send);
          return send ? offer(report, [...report.matchAll(/\bas draft (\d+); it's open in Mail\./g)].at(-1)?.[1], args.body, args.to) : report;
        }
        case "reply": {
          const sending = send ?? !/\bdraft\b/i.test(turn.request);
          const report = await direct("mail_reply", sending ? { ...args, final: undefined } : args, "Drafting a reply", sending);
          return sending ? offer(report, /\bDrafted a reply as draft (\d+): /.exec(report)?.[1], args.body) : report;
        }
        case "send": return direct("mail_send", args, "Sending the email");
        default: return direct("mail_inbox", args, "Checking your inbox");
      }
    },
  });
}
