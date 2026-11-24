import {
  Agent, type AgentInputItem, type Computer, computerTool, OpenAIResponsesModel, tool, type Tool,
} from "@openai/agents";
import type OpenAI from "openai";
import { MAX_OUTPUT_TOKENS } from "./keys.ts";
import type { Memory } from "./memory.ts";
import { findTrack, type SpotifyEnv } from "./spotify.ts";
import { MEMORY_GUIDE, memoryTools } from "./tools/memory.ts";
import { WEB_SEARCH_GUIDE, webSearch } from "./tools/web-search.ts";
import { calendarTool } from "./tools/calendar.ts";
import { remindersTool } from "./tools/reminders.ts";
import { shortcutTool } from "./tools/shortcuts.ts";

/** What a node answers for one tool call. `consent` is the question to ask before a consequential step. */
export interface NodeResult {
  ok: boolean;
  text?: string;
  image?: string;
  consent?: string;
  error?: string;
}

/** A tool a node offers beyond the fixed set, as it described it at hello (cua-driver's own tools). */
export interface NodeTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type Status =
  | { state: "thinking" }
  | { state: "acting"; device: string; app?: string; step: string };

/** The brain's side of one connected device. */
export interface NodeLink {
  device: string;
  tools: NodeTool[];
  /** Whether the node can take screenshots (Screen Recording is allowed). */
  screen: boolean;
  call(tool: string, args: Record<string, unknown>): Promise<NodeResult>;
  status(status: Status): void;
}

/**
 * Whether the node runs its consent check on this step, so an approval is
 * spent on it. Screenshots, reads, scrolls and moves never ask, and the
 * step the person approved usually comes after one of them.
 */
export function gated(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "computer") {
    const kind = (args.action as { type?: string } | undefined)?.type ?? "";
    return ["click", "double_click", "type", "keypress", "drag"].includes(kind);
  }
  return ["click", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "move_event", "delete_event", "run_shortcut"].includes(tool);
}

/** One run's shared state: the node, the abort switch and a consent question if one stopped it. */
export class Turn {
  readonly abort = new AbortController();
  consent?: string;
  /** The question the last turn stopped on, which confirm_pending turns into an approval. */
  pending?: string;
  /** The approved question, sent once with the next step so the node lets exactly that step through. */
  approved?: string;
  actions: string[] = [];
  /** Facts forgotten this turn, so the conversation history drops what mentioned them. */
  forgotten: string[] = [];
  /** A direct tool's report that answers the whole request; the run ends on it without another model call. */
  finalText?: string;

  /** @param request what the person said this turn. */
  constructor(readonly node: NodeLink, readonly request: string) {}

  async call(tool: string, args: Record<string, unknown>, step: string): Promise<NodeResult> {
    if (this.abort.signal.aborted) throw new Error("stopped");
    this.node.status({ state: "acting", device: this.node.device, step });
    const result = await this.node.call(tool, this.approved ? { ...args, approved: this.approved } : args);
    if (result.consent) {
      this.consent = result.consent;
      this.abort.abort();
      throw new Error("needs consent");
    }
    if (result.ok && this.approved && gated(tool, args)) this.approved = undefined;
    this.actions.push(`${step}: ${result.ok ? (result.text ?? "done").slice(0, 160) : `failed (${result.error})`}`);
    return result;
  }

  text(result: NodeResult): string {
    return result.ok ? (result.text ?? "done") : `Failed: ${result.error ?? "unknown error"}`;
  }
}

/** GPT-6.2's computer tool, executed by the node through cua-driver's desktop scope. */
class RemoteComputer implements Computer {
  environment = "mac" as const;
  constructor(private readonly turn: Turn) {}

  private async act(action: Record<string, unknown>, step: string): Promise<void> {
    const result = await this.turn.call("computer", { action }, step);
    if (!result.ok) throw new Error(result.error ?? "computer action failed");
  }

  async screenshot(): Promise<string> {
    const result = await this.turn.call("computer", { action: { type: "screenshot" } }, "Looking at the screen");
    if (!result.ok || !result.image) throw new Error(result.error ?? "no screenshot");
    return result.image;
  }
  click(x: number, y: number, button: string) { return this.act({ type: "click", x, y, button }, "Clicking"); }
  doubleClick(x: number, y: number) { return this.act({ type: "double_click", x, y }, "Double-clicking"); }
  scroll(x: number, y: number, scrollX: number, scrollY: number) {
    return this.act({ type: "scroll", x, y, scroll_x: scrollX, scroll_y: scrollY }, "Scrolling");
  }
  type(text: string) { return this.act({ type: "type", text }, "Typing"); }
  async wait() { await new Promise((resolve) => setTimeout(resolve, 800)); }
  move(x: number, y: number) { return this.act({ type: "move", x, y }, "Moving the pointer"); }
  keypress(keys: string[]) { return this.act({ type: "keypress", keys }, `Pressing ${keys.join("+")}`); }
  drag(path: [number, number][]) { return this.act({ type: "drag", path }, "Dragging"); }
}

/** The cua-driver tools the brain may call directly, besides the computer tool. */
const CUA_TOOLS = new Set([
  "list_apps", "list_windows", "get_window_state", "click", "type_text", "set_value",
  "press_key", "hotkey", "scroll", "invoke_menu",
]);

export const object = (properties: Record<string, unknown>, required: string[] = []): any =>
  ({ type: "object", properties, required, additionalProperties: false });

/** A clear yes with no negation, as the old app's DriveLoop.affirmative reads one. */
export function affirmative(text: string): boolean {
  const words = ` ${text.toLowerCase().replace(/[^a-z' ]/g, " ").replace(/\s+/g, " ").trim()} `;
  if (/ (no|not|don't|dont|wait|stop|cancel|never|nope) /.test(words)) return false;
  return ["yes", "yeah", "yep", "sure", "ok", "okay", "go ahead", "do it", "confirm", "approve", "send it", "pay", "delete it", "please do"]
    .some((yes) => words.startsWith(` ${yes} `));
}

export function instructions(now: Date, timeZone: string, screen: boolean): string {
  const local = now.toLocaleString("en-US", { timeZone, dateStyle: "full", timeStyle: "short" });
  return `You are Remy, a hands-free personal agent. The person talks to you by voice; a voice model speaks your replies aloud, so reply in one short, natural sentence with no markdown, lists or URLs. It is ${local} (${timeZone}).

You act on the person's Mac through tools. Choose the fastest path:
- Direct tools first: open_app, open_url (searches: https://www.google.com/search?q=...; a site's own search URL when they name a site), spotify_play (exact song), media, now_playing, dark_mode, new_note, scroll_page, scroll_until, switch_desktop, calendar, reminders (and timers), shortcut (one he already made, by name). Never use the screen for what those cover. When one direct tool is the whole request, set final: true on it: its report is spoken as your answer, which is faster.
${screen
    ? "- For anything else on screen use the computer tool (screenshots plus clicks and keys), or cua-driver's accessibility tools (get_window_state, then click/set_value/type_text by element_token) when they're quicker."
    : "- This Mac hasn't allowed Screen Recording, so there are no screenshots: use cua-driver's accessibility tools (list_windows, get_window_state for the text outline, then click/set_value/type_text by element_token, press_key, hotkey)."}
- Work in the background: the person keeps using the Mac while you act. When an app or page is only a means to the task (looking something up, copying a fact, filling a form), open it with background: true. Bring it to the front only when the point is to show it to them: "open Safari", "show me", "play this video". The computer tool sees and acts on the window of the app you're working in, even behind theirs, and never moves their pointer. Prefer cua-driver's element actions (get_window_state, then click/set_value/type_text by element_token): they work best in the background. Use pixel clicks for what the outline misses.
- Scrolling: scroll_page and scroll_until go to the pane the person means. Pass pane: "left" for a sidebar, a conversation or contact list, or a file list on the left; "right" for the content beside it. "Scroll until you find X" is scroll_until with the text of X: it scrolls and checks on the Mac, so don't loop screenshots yourself.
- Desktops (Spaces): switch_desktop goes to the next or previous desktop, or desktop N. Moving a window to another desktop isn't possible without taking the person's pointer: say so.
- Multi-app work (copy a fact from a page into a note): read the fact from the screen, then write it with new_note or by typing. Say what you found.
- "What's on my screen": look (a screenshot, or the front window's outline) and describe what matters in a sentence.

Be exact: the exact song, page, event, text or setting. A near match is wrong. Every tool reports what it found afterwards; read it before you say something is done. If spotify_play says the song does NOT match, it isn't done: try again (skip to another version, or a better title). Corrections ("no, not that one", "I meant the other one", "the live version") refer to what you just did: fix it.

Safety: never send, post, buy, pay, share or delete anything unless the person asked for exactly that, and even then the Mac asks them first. Never sign in or out, change account or privacy settings, or answer a permission prompt. Never type passwords. If the request is ambiguous, ask one short question instead of guessing. If something fails, say plainly what happened.

When the person says yes to a question you asked about a consequential step, call confirm_pending, then do the step. If instead they ask for something new, the question is dropped: do the new request.`;
}

export type BrainEnv = SpotifyEnv;

/** Marks a direct tool call as the whole request, so its report is the answer. */
const PANE = { type: "string", description: "Which scroll area: \"left\" (a sidebar or list on the left) or \"right\" (the content beside it). Leave it off for the main content." };
export const FINAL = { type: "boolean", description: "true when this call is the whole request: its report is then spoken as your answer and you don't reply. Leave it off if you'll do more afterwards." };

/** Runs one direct tool on the node and returns its report; with final: true the report is the answer. */
export type Direct = (name: string, args: Record<string, unknown>, step: string) => Promise<string>;

/** A tool report fit to be spoken: no web addresses. */
const spoken = (text: string) => text.replace(/https?:\/\/[^\s;,)]+/g, "the page").replace(/;\s*/g, ". ");

export function buildAgent(client: OpenAI, model: string, turn: Turn, env: BrainEnv, timeZone: string, memory: Memory): Agent {
  const call = (name: string, args: Record<string, unknown>, step: string) =>
    turn.call(name, args, step).then((result) => turn.text(result));
  const direct: Direct = async (name, args, step) => {
    const { final, ...rest } = args;
    const result = await turn.call(name, rest, step);
    if (final === true && result.ok) turn.finalText = spoken(turn.text(result));
    return turn.text(result);
  };

  const fixed: Tool[] = [
    ...(turn.node.screen ? [computerTool({ computer: new RemoteComputer(turn) })] : []),
    tool({
      name: "open_app", description: "Open a Mac app by name. In front by default; background: true opens it without taking the person's screen, to work in it.",
      parameters: object({ name: { type: "string" }, background: { type: "boolean" }, final: FINAL }, ["name"]), strict: false,
      execute: (args: any) => direct("open_app", args, `Opening ${args.name}`),
    }),
    tool({
      name: "open_url", description: "Open a web address in the default browser, or in a named browser app. In front by default; background: true opens it behind the person's windows, to work in it.",
      parameters: object({
        url: { type: "string" }, app: { type: "string", description: "Optional, such as Safari." }, background: { type: "boolean" }, final: FINAL,
      }, ["url"]),
      strict: false,
      execute: (args: any) => direct("open_url", args, "Opening the page"),
    }),
    tool({
      name: "spotify_play",
      description: "Play an exact song on Spotify. Returns what is playing afterwards; check it is the right song.",
      parameters: object({
        track: { type: "string" }, artist: { type: "string" },
        skip: { type: "integer", description: "Skip this many matching results, to play a different version." },
      }, ["track"]),
      strict: false,
      execute: async (args: any) => {
        const query = [args.track, args.artist].filter(Boolean).join(" ");
        const found = await findTrack(env, args.track, args.artist, args.skip ?? 0);
        return call("spotify_play", found ? { uri: found.uri, query, track: args.track } : { query, track: args.track }, `Playing ${query} on Spotify`);
      },
    }),
    tool({
      name: "media", description: "Press a media key: play, pause, next, previous, volume_up, volume_down or mute.",
      parameters: object({ key: { type: "string", enum: ["play", "pause", "next", "previous", "volume_up", "volume_down", "mute"] }, final: FINAL }, ["key"]),
      strict: false,
      execute: (args: any) => direct("media", args, `Media ${args.key}`),
    }),
    tool({
      name: "now_playing", description: "What Spotify or Music is playing now.",
      parameters: object({ final: FINAL }), strict: false,
      execute: (args: any) => direct("now_playing", args ?? {}, "Checking what's playing"),
    }),
    tool({
      name: "dark_mode", description: "Turn macOS dark mode on or off.",
      parameters: object({ on: { type: "boolean" }, final: FINAL }, ["on"]), strict: false,
      execute: (args: any) => direct("dark_mode", args, `Dark mode ${args.on ? "on" : "off"}`),
    }),
    tool({
      name: "new_note", description: "Create a note in Apple Notes and show it.",
      parameters: object({ title: { type: "string" }, body: { type: "string" }, final: FINAL }, ["title", "body"]), strict: false,
      execute: (args: any) => direct("new_note", args, "Writing a note"),
    }),
    tool({
      name: "scroll_page",
      description: "Scroll the window you're working in, like a person would: a bit, a screen (what \"scroll down\" means), or to the top or bottom. No screenshot needed.",
      parameters: object({
        direction: { type: "string", enum: ["up", "down"] },
        amount: { type: "string", enum: ["bit", "screen", "top", "bottom"] },
        pane: PANE,
        final: FINAL,
      }, ["direction"]),
      strict: false,
      execute: (args: any) => direct("scroll_page", args, `Scrolling ${args.direction}`),
    }),
    tool({
      name: "scroll_until",
      description: "Scroll a pane a screen at a time until something in it shows the given text (a name, a heading), checking after each scroll. Reports what it found or that it reached the end.",
      parameters: object({
        text: { type: "string", description: "Words that appear in what to find, such as a contact's name." },
        direction: { type: "string", enum: ["up", "down"] },
        pane: PANE,
        final: FINAL,
      }, ["text"]),
      strict: false,
      execute: (args: any) => direct("scroll_until", args, `Looking for ${args.text}`),
    }),
    tool({
      name: "switch_desktop",
      description: "Switch the Mac to another desktop (Space): the next or previous one, or desktop 1, 2, 3... Reports which desktop it's on.",
      parameters: object({ to: { type: "string", description: "\"next\", \"previous\", or a desktop number such as \"3\"." }, final: FINAL }, ["to"]),
      strict: false,
      execute: (args: any) => direct("switch_desktop", args, `Switching to desktop ${args.to}`),
    }),
    tool({
      name: "confirm_pending",
      description: "The person just said yes to the consequential step you asked about. Call this, then do that step.",
      parameters: object({}), strict: false,
      execute: async () => {
        if (!turn.pending) return "Nothing is waiting for approval.";
        if (!affirmative(turn.request)) {
          turn.pending = undefined;
          return "The person didn't clearly say yes, so nothing is approved. Treat what they said as a new request.";
        }
        turn.approved = turn.pending;
        turn.pending = undefined;
        return `Approved: ${turn.approved} Do that step now.`;
      },
    }),
  ];
  const passthrough = turn.node.tools.filter((t) => CUA_TOOLS.has(t.name)).map((t) => tool({
    name: t.name,
    description: t.description.slice(0, 1000),
    parameters: t.input_schema as any,
    strict: false,
    execute: (args: any) => call(t.name, args ?? {}, t.name.replaceAll("_", " ")),
  }));

  return new Agent({
    name: "Remy",
    instructions: `${instructions(new Date(), timeZone, turn.node.screen)}\n\n${WEB_SEARCH_GUIDE}\n\n${MEMORY_GUIDE}`,
    model: new OpenAIResponsesModel(client as any, model),
    modelSettings: {
      reasoning: { effort: "low" },
      maxTokens: MAX_OUTPUT_TOKENS,
      store: false,
      parallelToolCalls: false,
      providerData: { include: ["reasoning.encrypted_content"] },
    },
    toolUseBehavior: () => turn.finalText
      ? { isFinalOutput: true, isInterrupted: undefined, finalOutput: turn.finalText }
      : { isFinalOutput: false, isInterrupted: undefined },
    tools: [...fixed, webSearch(timeZone), ...memoryTools(memory, turn), shortcutTool(direct), calendarTool(direct), remindersTool(direct), ...passthrough],
  });
}

/** A 1×1 PNG that stands in for screenshots older than the last few, to keep each call small. */
const BLANK = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export function trimScreenshots(input: AgentInputItem[], keep = 2): AgentInputItem[] {
  let seen = 0;
  return input.slice().reverse().map((item: any) => {
    if (item?.type !== "computer_call_result" || item.output?.type !== "computer_screenshot") return item;
    seen += 1;
    return seen <= keep ? item : { ...item, output: { ...item.output, data: BLANK } };
  }).reverse();
}
