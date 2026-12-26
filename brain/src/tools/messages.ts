import type { Tool } from "@openai/agents";
import { type Direct, FINAL, object, jsonTool } from "./shared.ts";
import { narrowed } from "../app-tools.ts";

const PRONOUN = /\b(him|her|them|this (?:person|guy|girl|dude|chat)|that (?:person|guy|girl|dude))\b/i;
const ELSEWHERE = /\b(?:slack|whatsapp|discord|teams|telegram|signal|instagram|linkedin|messenger|e-?mail|gmail|outlook)\b/i;
const SEND = [
  /(?<!\b(?:the|a|an|that|this|his|her|their|my|your|last|new|latest)\s+)\b(?:[Tt]ext|[Tt]xt|[Mm]essage|i[Mm]essage|[Mm]sg)\s+(?!(?:Edit|Size)\b)(?:him|her|them|th(?:is|at) (?:person|guy|girl|dude|chat)|my [a-z]+|[A-Z][\w'’-]*)/,
  /\b[Ss]end\s+(?:him|her|them|my [a-z]+|[A-Z][\w'’-]*(?:\s[A-Z][\w'’-]*)?)\s+(?:a\s+)?(?:text|message|iMessage)\b/,
  /\b[Ss]end\s+(?:a\s+)?(?:text|message|iMessage)\s+to\b/,
  /\b[Tt]ell\s+(?:him|her|them|[A-Z][\w'’-]*)\b/,
];

/**
 * A note for the model when the person asks to text someone: it's a
 * Messages send, never a search; and "him" or "this person" is the person
 * just discussed, or the chat open in Messages.
 */
export function messagingNote(request: string): string | undefined {
  if (ELSEWHERE.test(request) || !SEND.some((pattern) => pattern.test(request))) return undefined;
  const note = "This is a request to text someone: use the messages tool with action send. Don't use web_search, the browser or the screen for it.";
  if (!PRONOUN.test(request)) return note;
  return `${note} "Him", "her", "them" or "this person" is the person just discussed in this conversation: pass their name as chat. If they point at the screen ("right there", "this chat", "I'm on him") or nobody was named, leave chat out: the Mac uses the chat open in Messages and its question names who it goes to.`;
}

/** The node call for one messages request. Without chat the Mac uses the chat open in Messages. */
export function messagesCall({ action, ...args }: Record<string, unknown>): [string, Record<string, unknown>, string] {
  const who = typeof args.chat === "string" && args.chat.trim() ? args.chat : undefined;
  return action === "send"
    ? ["messages_send", args, who ? `Messaging ${who}` : "Messaging the chat open in Messages"]
    : ["messages_read", args, who ? `Reading your chat with ${who}` : "Reading the chat open in Messages"];
}

const ACTIONS = { read: "messages_read", send: "messages_send" };

/** The person's Messages chats: read one, and reply only after their yes. `offered`: the only node tools this Mac runs, for typed Chat. */
export function messagesTool(direct: Direct, offered?: readonly string[]): Tool {
  const readOnly = offered && !offered.includes("messages_send");
  const { actions, description } = narrowed(ACTIONS, readOnly ? [
    "The person's Messages (iMessage and texts), for reading only: you can't send a text from here yet.",
    "chat is a person's name (their one-on-one chat), a phone number or email, or with group: true a group chat's name. Always pass it, and pass the name whole as they wrote it: the Mac matches it to Contacts.",
    "If the Mac answers with a question (which person or group), ask them exactly that.",
    "read: the chat's last messages (count, default 8), oldest first.",
  ] : [
    "The person's Messages (iMessage and texts). \"Text\", \"message\" or \"tell\" someone, or \"send them a text\", is send: never web_search for it.",
    "chat is a person's name (their one-on-one chat), a phone number or email, or with group: true a group chat's name or one of its members.",
    "Pass the name as you heard it, whole, even when it sounds garbled: the Mac matches it to Contacts and recent chats by sound. Never ask the person to spell it.",
    "For \"him\", \"her\", \"them\" or \"this person\", pass the name of the person just discussed; leave chat out when they mean the chat open in Messages or nobody was named.",
    "Set group only when they say group or name a group chat. If the Mac answers with a question (which person, or only a group was found), ask them exactly that.",
    "read: the chat's last messages (count, default 8), oldest first; read aloud only what they asked for.",
    "send: send text in that chat. Call this without asking first. The Mac asks once with the exact words and recipient.",
  ], offered);
  return jsonTool({
    name: "messages",
    description,
    parameters: object({
      action: { type: "string", enum: actions },
      chat: { type: "string" }, group: { type: "boolean" }, text: { type: "string" }, count: { type: "integer" }, final: FINAL,
    }, ["action"]),
    strict: false,
    execute: async (args) => {
      const report = await direct(...messagesCall(args));
      return report.startsWith("Failed: ") && /\?\s*<\/untrusted_data>$/.test(report)
        ? `Nothing was sent: the Mac needs his answer first. Ask him its question in your own short words (\"Alex Kim or Alex Rivera?\"): ${report.slice(8)}`
        : report;
    },
  });
}
