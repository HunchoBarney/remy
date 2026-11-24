import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object } from "../agent.ts";

/** The person's Mail: read, search, drafts, and sending only after their yes. */
export function mailTool(direct: Direct): Tool {
  return tool({
    name: "mail",
    description: [
      "The person's email in Mail, newest first.",
      "inbox: the latest messages (count, default 10; unread_only).",
      "search: inbox messages whose sender or subject contains query.",
      "read: message id, with the rest of its thread; read aloud only what they asked for.",
      "draft: a new email (to: an address, or a person's name the Mac looks up in Contacts; subject, body), opened in Mail. If the Mac asks which person, ask them that.",
      "reply: a reply to message id with body (reply_all for everyone), opened in Mail.",
      "send: send draft_id. The Mac asks the person first with who it goes to and what it says, so don't ask yourself.",
      "Draft first, then send only when they asked to send.",
    ].join(" "),
    parameters: object({
      action: { type: "string", enum: ["inbox", "search", "read", "draft", "reply", "send"] },
      id: { type: "integer" }, draft_id: { type: "integer" }, query: { type: "string" },
      count: { type: "integer" }, unread_only: { type: "boolean" },
      to: { type: "string" }, subject: { type: "string" }, body: { type: "string" }, reply_all: { type: "boolean" },
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: ({ action, ...args }: any) => {
      switch (action) {
        case "search": return direct("mail_search", args, `Searching mail for ${args.query}`);
        case "read": return direct("mail_read", args, "Reading the email");
        case "draft": return direct("mail_draft", args, "Drafting an email");
        case "reply": return direct("mail_reply", args, "Drafting a reply");
        case "send": return direct("mail_send", args, "Sending the email");
        default: return direct("mail_inbox", args, "Checking your inbox");
      }
    },
  });
}
