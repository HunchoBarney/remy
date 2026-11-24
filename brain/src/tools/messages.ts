import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object } from "../agent.ts";

/** The person's Messages chats: read one, and reply only after their yes. */
export function messagesTool(direct: Direct): Tool {
  return tool({
    name: "messages",
    description: [
      "The person's Messages (iMessage and texts), by chat: a contact's or group's name as it shows in Messages, or a phone number or email.",
      "read: the chat's last messages (count, default 8), oldest first; read aloud only what they asked for.",
      "send: send text in that chat. The Mac asks the person first with the exact words, so don't ask yourself.",
    ].join(" "),
    parameters: object({
      action: { type: "string", enum: ["read", "send"] },
      chat: { type: "string" }, text: { type: "string" }, count: { type: "integer" }, final: FINAL,
    }, ["action", "chat"]),
    strict: false,
    execute: ({ action, ...args }: any) => action === "send"
      ? direct("messages_send", args, `Messaging ${args.chat}`)
      : direct("messages_read", args, `Reading your chat with ${args.chat}`),
  });
}
