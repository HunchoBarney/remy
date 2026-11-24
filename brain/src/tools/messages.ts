import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object } from "../agent.ts";

/** The person's Messages chats: read one, and reply only after their yes. */
export function messagesTool(direct: Direct): Tool {
  return tool({
    name: "messages",
    description: [
      "The person's Messages (iMessage and texts). chat is a person's name (their one-on-one chat), a phone number or email, or with group: true a group chat's name or one of its members.",
      "Set group only when they say group or name a group chat. If the Mac answers with a question (which person, or only a group was found), ask them exactly that.",
      "read: the chat's last messages (count, default 8), oldest first; read aloud only what they asked for.",
      "send: send text in that chat. The Mac asks the person first with the exact words, so don't ask yourself.",
    ].join(" "),
    parameters: object({
      action: { type: "string", enum: ["read", "send"] },
      chat: { type: "string" }, group: { type: "boolean" }, text: { type: "string" }, count: { type: "integer" }, final: FINAL,
    }, ["action", "chat"]),
    strict: false,
    execute: ({ action, ...args }: any) => action === "send"
      ? direct("messages_send", args, `Messaging ${args.chat}`)
      : direct("messages_read", args, `Reading your chat with ${args.chat}`),
  });
}
