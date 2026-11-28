import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object, type NodeResult, type Turn } from "../agent.ts";

export const TV_GUIDE = "His TV, a Fire TV or a Roku: the tv tool drives it from the Mac over his Wi-Fi, in its own run, so Mac work and TV work go on side by side. Use it whenever he says the TV, or names a streaming app to watch. "
  + "status: whether it's on, the app in front and what's playing. open: an app by name; with query, an app with a search page (YouTube) opens that search; with url, the app opens that title's page. To play a show or film, find its page with web_search (tv.apple.com, netflix.com/title, youtube.com/watch, disneyplus.com, primevideo.com, hulu.com) and open it in its app with url. "
  + "key presses remote buttons (home, back, up, down, left, right, select, play_pause, rewind, fast_forward, menu, search, captions; times repeats one). type types into the focused search box (submit: true presses enter). volume up, down, mute or set (a level), power on or off, look returns a screenshot so you can see where the focus is. "
  + "Work step by step and check: after a search or a title page opens, look, move the focus with the arrows, press select in a call of its own, then check with status or look before you say it's playing. Protected video shows black in a screenshot; status still names what's playing. Pausing, playing, volume and power are one key or call: set final: true on it. A Roku has no look and no volume level, so on a Roku check with status and turn the volume up or down. "
  + "The Mac asks him before a select that buys, rents or subscribes and before anything chosen in the TV's Settings, so don't ask first yourself. Never install or uninstall apps or change settings he didn't ask for. When it says the TV is off, ADB debugging is off, to allow the prompt on the TV, or to change the Roku's Control by mobile apps setting, tell him that in a few words. When he tells you the TV's IP address, call setup with it once.";

/** Whether a home gets TV control: the owner's always, testers' once the TV var says "testers". */
export function tvAllowed(owner: boolean, mode: string | undefined): boolean {
  return owner || mode === "testers";
}

const ACTIONS = ["status", "open", "key", "type", "volume", "power", "look", "setup"] as const;
export const TV_KEYS = ["home", "back", "up", "down", "left", "right", "select", "menu", "search", "play_pause", "play", "pause", "stop", "rewind", "fast_forward", "next", "previous", "captions"];

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The node call for one TV action, and the step he sees while it runs. */
export function tvCall({ action, ...args }: Record<string, unknown>): [string, Record<string, unknown>, string] {
  const app = text(args.app);
  switch (action) {
    case "open": return ["tv_open", { app: app ?? "", ...(text(args.query) ? { query: text(args.query) } : {}), ...(text(args.url) ? { url: text(args.url) } : {}) },
      "Opening " + (app ?? "an app") + " on the TV"];
    case "key": {
      const keys = (Array.isArray(args.keys) ? args.keys : [args.keys]).filter((key) => typeof key === "string" && key).map(String);
      return ["tv_key", { keys, ...(Number.isInteger(args.times) ? { times: args.times } : {}), ...(args.long === true ? { long: true } : {}) },
        "Pressing " + keys.join(", ").replaceAll("_", " ") + " on the TV"];
    }
    case "type": return ["tv_type", { text: args.text ?? "", submit: args.submit === true }, "Typing on the TV"];
    case "volume": return ["tv_volume", { action: args.volume ?? "up", ...(Number.isInteger(args.steps) ? { steps: args.steps } : {}), ...(Number.isInteger(args.level) ? { level: args.level } : {}) },
      args.volume === "set" ? "Setting the TV's volume to " + args.level : "TV volume " + (args.volume ?? "up")];
    case "power": return ["tv_power", { action: args.power === "off" ? "off" : "on" }, args.power === "off" ? "Turning the TV off" : "Turning the TV on"];
    case "look": return ["tv_look", {}, "Looking at the TV"];
    case "setup": return ["tv_setup", { ...(text(args.host) ? { host: text(args.host) } : {}) }, "Connecting to the TV"];
    default: return ["tv_status", {}, "Checking the TV"];
  }
}

/** His TV, through adb (Fire TV) or ECP (Roku) on the Mac. A screenshot goes to the model only from look. */
export function tvTool(turn: Turn, direct: Direct, report: (result: NodeResult) => string): Tool {
  return tool({
    name: "tv",
    description: "His TV, a Fire TV or a Roku: status, open (app, with query or url), key (remote buttons), type, volume, power, look (a screenshot, Fire TV only), setup (its IP address).",
    parameters: object({
      action: { type: "string", enum: [...ACTIONS] },
      app: { type: "string", description: "open: the app, such as Netflix, YouTube, Prime Video, Disney+, Hulu, Apple TV, Max." },
      query: { type: "string", description: "open: what to search for, in an app with a search page (YouTube)." },
      url: { type: "string", description: "open: a title's page from web_search, opened in its app." },
      keys: { type: "array", items: { type: "string", enum: TV_KEYS }, description: "key: buttons to press in order." },
      times: { type: "integer", description: "key: press each this many times (1-20)." },
      long: { type: "boolean", description: "key: a long press of one button." },
      text: { type: "string", description: "type: what to type, plain letters and digits." },
      submit: { type: "boolean", description: "type: press enter afterwards." },
      volume: { type: "string", enum: ["up", "down", "mute", "set"] },
      steps: { type: "integer", description: "volume up or down: how many steps (3 by default)." },
      level: { type: "integer", description: "volume set: the level." },
      power: { type: "string", enum: ["on", "off"] },
      host: { type: "string", description: "setup: the TV's IP address as he said it." },
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: async (args: any) => {
      const [name, call, step] = tvCall(args ?? {});
      if (name !== "tv_look") return direct(name, { ...call, final: args?.final }, step);
      const result = await turn.call(name, call, step);
      const said = report(result);
      if (!result.ok || !result.image) return said;
      return [{ type: "text", text: said }, { type: "image", image: "data:image/png;base64," + result.image, detail: "auto" }] as any;
    },
  });
}
