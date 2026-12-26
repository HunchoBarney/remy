import type { Tool } from "@openai/agents";
import { isRemyViewAlias, REMY_VIEW_FALLBACK } from "../remy-views.ts";
import { openItemNote, sameOpenName } from "../open-item.ts";
import { confirmedPlayback, findTrack, trackURI, type SpotifyEnv } from "../spotify.ts";
import { untrusted } from "../untrusted.ts";
import { type Direct, FINAL, jsonTool, type NodeLink, type NodeResult, object, type Turn } from "./shared.ts";

const PANE = { type: "string", description: "left for the sidebar, right for its adjacent content. Omit for the main content." };
const OPEN_AND_ARRANGE = new Set(["left", "right", "top", "bottom", "fill", "center", "move", "resize", "display", "full_screen"]);

/** A tool report fit to be spoken: no web addresses. */
const spoken = (text: string) => text.replace(/https?:\/\/[^\s;,)]+/g, "the page").replace(/;\s*/g, ". ");

export const remyAlias = (node: NodeLink, name: string, args: Record<string, unknown>) => (node.kind ?? "mac") === "mac"
  && ((name === "open_app" && isRemyViewAlias(args.name)) || (name === "window" && args.action === "show_app" && isRemyViewAlias(args.app)));

export function directCalls(turn: Turn) {
  const report = (result: NodeResult, device = turn.node.device) => result.unsure ? result.error ?? "Outcome unknown. Don't run it again."
    : result.ok
    ? untrusted(device, turn.text(result))
    : `Failed: ${untrusted(device, result.error ?? "unknown error")}`;
  const directReport = (result: NodeResult, final: unknown) => {
    if (turn.openItem) return `${report(result)}\n${openItemNote(turn.openItem)}`;
    if (final === true && result.ok) turn.finalText = spoken(turn.text(result));
    return report(result);
  };
  const appMissing = (result: NodeResult) => !result.ok && !result.unsure && !result.busy && /\bno app (?:is )?called\b/i.test(result.error ?? "");
  const direct: Direct = async (name, args, step, draftForSend) => {
    const { final, ...rest } = args;
    if (remyAlias(turn.node, name, rest)) return REMY_VIEW_FALLBACK;
    const item = turn.openItem;
    if (item?.app && (name === "open_app" || name === "open_url" || (name === "window" && rest.action === "show_app"))) {
      const key = name === "open_app" ? "name" : "app";
      if (!sameOpenName(rest[key], item.app)) return openItemNote(item);
      rest[key] = item.app;
    }
    if (item && !item.app && name === "open_app") {
      const wanted = item.appFallback;
      const look = item.read?.looked;
      if (!wanted || item.triedLaunch || item.write || !look || rest.background === true || !sameOpenName(rest.name, wanted)
        || look.text?.match(/"[^"\n]*"|“[^”\n]*”/g)?.some((label) => sameOpenName(label.slice(1, -1), wanted))) return openItemNote(item);
      item.triedLaunch = true;
      const result = await turn.call(name, { name: wanted }, step);
      const front = result.text?.replace(/, on desktop [1-9]\d*\.$/i, ".");
      if (result.ok && !result.unsure && (sameOpenName(front, `${wanted} is open and in front.`) || sameOpenName(front, `${wanted} is in front.`))) {
        item.verified = true;
        turn.finalText = spoken(turn.text(result));
      } else if (appMissing(result)) item.inspected = true;
      return directReport(result, false);
    }
    const last = final === true && !turn.openItem;
    const result = await turn.call(name, rest, step, turn.node, last, draftForSend);
    if (name === "open_app" && turn.opening?.launch && !turn.openItem && appMissing(result)) {
      turn.openItem = { label: turn.opening.label };
      if (turn.node.tools.some((tool) => tool.name === "list_windows")) {
        await turn.call("list_windows", {}, "Looking for the requested item");
      }
      return `${directReport(result, false)}${turn.openItem.windows ? "\n" + untrusted(turn.node.device, turn.openItem.windows) : ""}`;
    }
    return directReport(result, final);
  };
  return { direct, directReport, report };
}

function windowTool(turn: Turn, windowLayout: boolean, { direct, directReport, report }: ReturnType<typeof directCalls>): Tool {
  return jsonTool({
    name: "window",
    description: `Direct Mac window control; no screen reads or clicks for these actions. Tile left/right/top/bottom, fill, center, move/resize (points from display top-left), display (another monitor), full_screen/exit_full_screen, ${windowLayout ? "side_by_side (two apps), " : ""}minimize/restore, close, hide/quit/show app, switch desktop (Space), or open/close Mission Control. The report says what happened and if Mission Control covers it.`,
    parameters: object({
      action: { type: "string", enum: ["left", "right", "top", "bottom", "fill", "center", "move", "resize", "display", "full_screen", "exit_full_screen", ...(windowLayout ? ["side_by_side"] : []), "minimize", "restore", "close", "hide_app", "quit_app", "show_app", "desktop", "mission_control", "close_mission_control"] },
      app: { type: "string", description: "Named app, or omit for the front window." + (windowLayout ? " For side_by_side, the app on the left." : "") },
      ...(windowLayout ? { other_app: { type: "string", description: "For side_by_side: the app on the right, on the left app's display." } } : {}),
      open_first: { type: "boolean", description: "Open the named app before tiling, filling, centering, moving, resizing, changing display, or going full screen." },
      display: { type: "string", description: "For display: \"next\" or a number; 2 is the second monitor." },
      to: { type: "string", description: "For desktop: \"next\", \"previous\", or a desktop number such as \"3\"." },
      x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" },
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: async ({ open_first, wait_for_window: _wait, other_app, ...args }: Record<string, unknown> & { action: string }) => {
      if (open_first === true && !OPEN_AND_ARRANGE.has(args.action)) return "open_first is for single-window layout actions only.";
      if (args.action === "desktop") return direct("switch_desktop", { to: args.to ?? "next", final: args.final }, `Switching to desktop ${args.to ?? "next"}`);
      if (args.action === "mission_control") return direct("mission_control", { open: true, final: args.final }, "Opening Mission Control");
      if (args.action === "close_mission_control") return direct("mission_control", { open: false, final: args.final }, "Closing Mission Control");
      if (typeof args.action === "string" && args.action.toLowerCase() === "side_by_side") {
        if (!windowLayout) return "This Mac doesn't support that window action. Place the apps left and right separately.";
        args.action = "side_by_side";
        args.other_app = other_app;
      }
      const step = `Window: ${args.action}`;
      if (open_first !== true) return direct("window", args, step);
      if (turn.openItem) return openItemNote(turn.openItem);
      if (typeof args.app !== "string" || !args.app.trim()) return "Name the app to open and arrange.";
      if (remyAlias(turn.node, "open_app", { name: args.app })) return REMY_VIEW_FALLBACK;
      const opened = await turn.call("open_app", { name: args.app }, `Opening ${args.app}`);
      if (!opened.ok) return report(opened);
      if (windowLayout) return direct("window", { ...args, wait_for_window: true }, step);
      const { final, ...nodeArgs } = args;
      for (let retry = 0; ; retry++) {
        const result = await turn.call("window", nodeArgs, step);
        if (result.ok || retry === 2 || !result.error?.endsWith(" has no window to move.")) return directReport(result, final);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    },
  });
}

export function desktopTools(turn: Turn, env: SpotifyEnv, windowLayout: boolean, calls: ReturnType<typeof directCalls>): Tool[] {
  const { direct, report } = calls;
  return [
    jsonTool({
      name: "open", description: "Open an app or URL. In front unless background: true. For an app opened to arrange its window, use window with open_first instead.",
      parameters: object({
        app: { type: "string", description: "An app to open, or the browser for url, such as Safari. \"browser\" opens his default browser (\"open my browser\")." },
        url: { type: "string", description: "A web address; searches use https://www.google.com/search?q=..." },
        background: { type: "boolean" },
        new_tab: { type: "boolean", description: "Only when he asks for a new tab: open url beside the page his browser already shows on that site." },
        final: FINAL,
      }), strict: false,
      execute: (args) => args.url
        ? direct("open_url", { url: args.url, app: args.app, background: args.background, new_tab: args.new_tab, final: args.final }, "Opening the page")
        : direct("open_app", { name: args.app ?? "", background: args.background, final: args.final }, `Opening ${args.app}`),
    }),
    jsonTool({
      name: "spotify_play",
      description: "Play an exact track on Spotify; starts Spotify if needed. Try track and artist directly for an ordinary request. Supply the exact Spotify track URL if known, or get it with web_search for a specific version or after an unconfirmed result. Use final for the last step; it only stops on confirmed playback.",
      parameters: object({
        track: { type: "string" }, artist: { type: "string" },
        url: { type: "string", description: "The song's open.spotify.com/track/... page from web_search." },
        skip: { type: "integer", description: "Without url: skip this many matching results." },
        final: FINAL,
      }, ["track"]),
      strict: false,
      execute: async (args: { track: string; artist?: string; url?: string; skip?: number; final?: boolean }) => {
        const query = [args.track, args.artist].filter(Boolean).join(" ");
        const uri = trackURI(args.url) ?? (await findTrack(env, args.track, args.artist, args.skip ?? 0))?.uri;
        const result = await turn.call("spotify_play", { ...(uri ? { uri } : {}), query, track: args.track }, `Playing ${query} on Spotify`);
        const playing = result.ok && confirmedPlayback(result.text, args.track, args.artist);
        if (args.final === true && playing) turn.finalText = spoken(playing);
        return result.ok && !playing ? `Playback not confirmed: ${report(result)}` : report(result);
      },
    }),
    jsonTool({
      name: "media", description: "Music and media: play, pause, next, previous, volume_up, volume_down, mute, or now_playing (what Spotify or Music is playing).",
      parameters: object({ action: { type: "string", enum: ["play", "pause", "next", "previous", "volume_up", "volume_down", "mute", "now_playing"] }, final: FINAL }, ["action"]),
      strict: false,
      execute: (args) => args.action === "now_playing"
        ? direct("now_playing", { final: args.final }, "Checking what's playing")
        : direct("media", { key: args.action, final: args.final }, `Media ${args.action}`),
    }),
    jsonTool({
      name: "new_note", description: "Create a note in Apple Notes and show it.",
      parameters: object({ title: { type: "string" }, body: { type: "string" }, final: FINAL }, ["title", "body"]), strict: false,
      execute: (args) => direct("new_note", args, "Writing a note"),
    }),
    jsonTool({
      name: "scroll_page",
      description: "Scroll the working window or pane, one screen by default. With until, the Mac scrolls and checks for that text. No screenshot needed.",
      parameters: object({
        direction: { type: "string", enum: ["up", "down"] },
        amount: { type: "string", enum: ["bit", "screen", "top", "bottom"] },
        until: { type: "string", description: "Words that appear in what to find, such as a contact's name." },
        pane: PANE,
        final: FINAL,
      }),
      strict: false,
      execute: (args) => args.until
        ? direct("scroll_until", { text: args.until, direction: args.direction ?? "down", pane: args.pane, final: args.final }, `Looking for ${args.until}`)
        : direct("scroll_page", args, `Scrolling ${args.direction ?? "down"}`),
    }),
    windowTool(turn, windowLayout, calls),
    jsonTool({
      name: "system",
      description: "The Mac's own settings: volume (level 0-100), volume_up, volume_down, mute, unmute, brightness (level 0-100, built-in display), brightness_up, brightness_down, wifi, bluetooth, night_shift, focus (Do Not Disturb) or dark_mode (each with on true or false), lock, sleep_display, status (volume, brightness, Wi-Fi and battery).",
      parameters: object({
        action: { type: "string", enum: ["volume", "volume_up", "volume_down", "mute", "unmute", "brightness", "brightness_up", "brightness_down", "wifi", "bluetooth", "night_shift", "focus", "dark_mode", "lock", "sleep_display", "status"] },
        level: { type: "number" }, on: { type: "boolean" },
        final: FINAL,
      }, ["action"]),
      strict: false,
      execute: (args: Record<string, unknown> & { action: string }) => {
        const on = args.on ?? true;
        if (args.action === "dark_mode") return direct("dark_mode", { on, final: args.final }, `Dark mode ${on ? "on" : "off"}`);
        if (["bluetooth", "night_shift", "focus"].includes(args.action)) return direct(`set_${args.action}`, { on, final: args.final }, `${args.action} ${on ? "on" : "off"}`);
        return direct("system", args, `System: ${args.action}`);
      },
    }),
    jsonTool({
      name: "clipboard", description: "Read the clipboard's text (only when the person asks about it), or write text to it for pasting.",
      parameters: object({ action: { type: "string", enum: ["read", "write"] }, text: { type: "string" }, final: FINAL }, ["action"]),
      strict: false,
      execute: (args) => args.action === "write"
        ? direct("clipboard_write", { text: args.text ?? "", final: args.final }, "Copying")
        : direct("clipboard_read", { include_text: true, final: args.final }, "Reading the clipboard"),
    }),
  ];
}
