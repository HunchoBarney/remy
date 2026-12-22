/**
 * The Mac tools typed Chat may use while the Mac is in app-only mode: no voice, no Mac control (docs/node-protocol.md,
 * "Chat's own Mac tools"). They run through Calendar, Reminders, Mail and Messages directly, never cua-driver.
 */

/** Offered in `hello.capabilities` by an app-only Mac that lists these tools, and echoed in `features` when the brain will use them. */
export const APP_TOOLS_CAPABILITY = "app-only.tools.v1";

/** Everything app-only Chat may ever run on a Mac, whatever the Mac offers. Sending a text isn't here: the Mac has no safe route for it outside voice (KAR-479). */
const ALLOWED = [
  "calendar_events", "new_event", "move_event", "delete_event", "reminders", "add_reminder", "complete_reminder",
  "mail_inbox", "mail_search", "mail_read", "mail_draft", "mail_reply", "mail_send", "messages_read",
];

/** The allowed names among a hello's tools, or among names kept from one. */
export function appTools(offered: unknown): string[] {
  const names = new Set(Array.isArray(offered) ? offered.map((tool) => typeof tool === "string" ? tool : tool?.name) : []);
  return ALLOWED.filter((name) => names.has(name));
}

/**
 * A Mac tool's actions (each with the node tool it runs) and description lines, cut to what `offered` can run. Without
 * `offered`, a Mac with its full tools, both stay whole.
 */
export function narrowed(actions: Record<string, string>, lines: string[], offered?: readonly string[]): { actions: string[]; description: string } {
  const kept = Object.keys(actions).filter((action) => !offered || offered.includes(actions[action]));
  const gone = Object.keys(actions).filter((action) => !kept.includes(action));
  return { actions: kept, description: lines.filter((line) => !gone.some((action) => line.startsWith(`${action}:`))).join(" ") };
}

const GROUPS: [name: string, tools: string[]][] = [
  ["Calendar", ["calendar_events", "new_event", "move_event", "delete_event"]],
  ["Reminders", ["reminders", "add_reminder", "complete_reminder"]],
  ["Mail", ["mail_inbox", "mail_search", "mail_read", "mail_draft", "mail_reply", "mail_send"]],
  ["Messages", ["messages_read"]],
];

/** Which of the Mac's apps these tools reach. */
export const appsOf = (offered: readonly string[]): string[] =>
  GROUPS.filter(([, tools]) => tools.some((tool) => offered.includes(tool))).map(([name]) => name);

/** What typed Chat is told about them. Only a request that has them carries this, so every other prompt stays as it was. */
export function appToolsGuide(offered: readonly string[]): string {
  const apps = appsOf(offered);
  const planned = [offered.includes("calendar_events") && "Calendar", offered.includes("reminders") && "Reminders"].filter(Boolean);
  return [
    `This Mac's own apps: you can use ${apps.join(", ")} on this Mac through their tools, and nothing else on it.`,
    "When a connected account fits the request, use its tool. Use the Mac's app when the person names it, or when no connected account fits. Answer an email where you found it.",
    planned.length ? `agenda and to_dos don't show what is only in this Mac's ${planned.join(" and ")}. When the person asks what's on or what's due, look in both.` : "",
    "Sending an email and moving or deleting an event each stop on a card in this window, which the person taps. Call the tool when they ask for the step, without asking them first. A typed yes doesn't approve it.",
    apps.includes("Messages") ? "Messages is for reading only: you can't send a text yet. Say so plainly and offer the words for them to send." : "",
    "If a tool says Remy isn't allowed to use an app, tell the person exactly which setting it names. If it says the app took too long or it isn't sure what happened, say that and don't repeat the step.",
  ].filter(Boolean).join(" ");
}
