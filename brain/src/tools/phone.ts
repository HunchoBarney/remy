import { tool, type Tool } from "@openai/agents";
import { object, type NodeResult, type Turn } from "../agent.ts";

export const PHONE_GUIDE = "His iPhone: the phone tool drives it through iPhone Mirroring on the Mac, like the Mac's own apps: read (the screen's text with tap points; look: true adds a screenshot for icons or layout the text misses), open (any app by name), tap (by its text, or x and y from the last read; long: true for a long press), type (into the focused field; submit: true presses Return), swipe, scroll, drag, home, back and app_switcher. "
  + "Work step by step: each report says what the screen shows afterwards, so check the step landed before the next, and read again when unsure. "
  + "Use the phone for what only the phone has (authenticator codes, sign-in approvals, Lyft, smart home, deliveries, phone settings, app-only chats and posts) or when he asks for it. Prefer the Mac or a connected app when one does the job: SMS codes are in Messages, notifications on the Mac, Uber and food orders in the browser or a connected app first, with the phone as the backup. "
  + "Codes: say them digit by digit, or type them into the Mac field he's on; never remember them. The Mac asks him before anything on the phone that sends, pays, buys, deletes, approves or posts, so don't ask first yourself. "
  + "When it says a step needs Face ID, the camera, the microphone or a permission prompt, tell him to do that part on the phone. Money apps stay blocked unless he allowed them. Never type passwords or passcodes.";

const ACTIONS = ["read", "open", "tap", "type", "swipe", "scroll", "drag", "home", "back", "app_switcher"] as const;

/** The node call for one phone action, and the step he sees while it runs. */
export function phoneCall({ action, ...args }: Record<string, unknown>): [string, Record<string, unknown>, string] {
  const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
  const text = typeof args.text === "string" && args.text.trim() ? args.text.trim() : undefined;
  const direction = typeof args.direction === "string" ? args.direction : undefined;
  switch (action) {
    case "open": return ["phone_open", { app: app ?? "" }, "Opening " + (app ?? "an app") + " on your iPhone"];
    case "tap": return ["phone_tap", args, (args.long === true ? "Long-pressing " : "Tapping ") + (text ? "“" + text + "”" : "a spot") + " on your iPhone"];
    case "type": return ["phone_type", { text: args.text ?? "", submit: args.submit === true }, "Typing on your iPhone"];
    case "swipe": return ["phone_swipe", { direction: direction ?? "" }, "Swiping " + (direction ?? "") + " on your iPhone"];
    case "scroll": return ["phone_scroll", { direction: direction ?? "down", ...(args.amount === undefined ? {} : { amount: args.amount }) }, "Scrolling " + (direction ?? "down") + " on your iPhone"];
    case "drag": return ["phone_drag", args, "Dragging on your iPhone"];
    case "home": return ["phone_go", { to: "home" }, "Going home on your iPhone"];
    case "back": return ["phone_go", { to: "back" }, "Going back on your iPhone"];
    case "app_switcher": return ["phone_go", { to: "app_switcher" }, "Opening your iPhone's app switcher"];
    default: return ["phone_read", { ...(app ? { app } : {}), ...(typeof args.query === "string" ? { query: args.query } : {}), look: args.look === true },
      app ? "Reading " + app + " on your iPhone" : "Reading your iPhone"];
  }
}

/** Numbers that could be a code (four or more digits, with spaces or dashes between), for what a phone turn keeps. */
const CODE = /\d(?:[ -]?\d){3,}/g;
export const masked = (text: string) => text.replace(CODE, "[number]");

/** His iPhone, through iPhone Mirroring on the Mac. A screenshot goes to the model only when it asks with look. */
export function phoneTool(turn: Turn, report: (result: NodeResult) => string): Tool {
  return tool({
    name: "phone",
    description: "His iPhone, through iPhone Mirroring on the Mac: read, open, tap, type, swipe, scroll, drag, home, back, app_switcher. x and y are pixels of the last read's screen; pass width (that screen's width) with them.",
    parameters: object({
      action: { type: "string", enum: [...ACTIONS] },
      app: { type: "string", description: "read or open: the app's name, as on his Home Screen." },
      query: { type: "string", description: "read: words to find; returns those lines and the ones just below (a code under its account name)." },
      look: { type: "boolean", description: "read: also return a screenshot, for icons or layout the text misses." },
      text: { type: "string", description: "tap: the text of what to tap. type: the text to type, one line." },
      index: { type: "integer", description: "tap: which match when the text shows more than once, 1 the top one." },
      x: { type: "number" }, y: { type: "number" }, width: { type: "number" },
      long: { type: "boolean", description: "tap: a long press." },
      submit: { type: "boolean", description: "type: press Return afterwards." },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer" },
      from_x: { type: "number" }, from_y: { type: "number" }, to_x: { type: "number" }, to_y: { type: "number" },
    }, ["action"]),
    strict: false,
    execute: async (args: any) => {
      const result = await turn.call(...phoneCall(args ?? {}));
      const text = report(result);
      if (!result.ok || !result.image) return text;
      return [{ type: "text", text }, { type: "image", image: "data:image/png;base64," + result.image, detail: "auto" }] as any;
    },
  });
}
