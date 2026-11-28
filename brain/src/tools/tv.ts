import { tool, type Tool } from "@openai/agents";
import { type Direct, FINAL, object, type NodeResult, type Turn } from "../agent.ts";

export const TV_GUIDE = "His TV (Fire TV, Roku, Google TV, LG webOS or Samsung Tizen): the tv tool drives it from the Mac over his Wi-Fi, in its own run, so Mac work and TV work go on side by side. Use it whenever he says the TV, or names a streaming app to watch. "
  + "status: whether it's on, the app in front and what's playing. open: an app by name; with query, an app with a search page (YouTube) opens that search; with url, the app opens that title's page. To play a show or film, find its page with web_search (tv.apple.com, netflix.com/title, youtube.com/watch, disneyplus.com, primevideo.com, hulu.com) and open it in its app with url. "
  + "key presses remote buttons (home, back, up, down, left, right, select, play_pause, rewind, fast_forward, menu, search, captions; times repeats one). type types into the focused search box (submit: true presses enter). volume up, down, mute or set (a level), power on or off, look returns a screenshot so you can see where the focus is. "
  + "Work step by step and check before you say a title is playing. On Fire TV, look can show the focus; a protected picture comes back black. On other TVs use status, and say when it can't tell what's playing. Use volume steps on Roku, Google TV and Samsung. LG and Samsung open apps by name where supported, not a link or search, and need the TV remote to wake. On LG use play or pause, not play_pause. On Samsung, submit asks the TV keyboard to finish input instead of sending an Enter key; status confirms the connection, not what's playing or whether a command took effect. Pausing, playing, volume and power are one key or call: set final: true on it. "
  + "Send select in a call of its own. The Mac asks when it can't check what something will choose, so don't ask first yourself. Never install or uninstall apps or change settings he didn't ask for. Relay any setup steps the TV reports. If he tells you a Fire TV or Roku IP address, call setup with it once. Google TV, LG and Samsung pair from Remy Home, with the code or Allow prompt shown on the TV.";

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

/** His TV on the Mac. A screenshot goes to the model only from look. */
export function tvTool(turn: Turn, direct: Direct, report: (result: NodeResult) => string): Tool {
  return tool({
    name: "tv",
    description: "His Fire TV, Roku, Google TV, LG webOS or Samsung Tizen: status, open (app, with query or url where supported), key, type, volume, power, look (Fire TV only), setup.",
    parameters: object({
      action: { type: "string", enum: [...ACTIONS] },
      app: { type: "string", description: "open: the app, such as Netflix, YouTube, Prime Video, Disney+, Hulu, Apple TV, Max." },
      query: { type: "string", description: "open: what to search for, in an app with a search page (YouTube)." },
      url: { type: "string", description: "open: a title's page from web_search, opened in its app." },
      keys: { type: "array", items: { type: "string", enum: TV_KEYS }, description: "key: buttons to press in order." },
      times: { type: "integer", description: "key: press each this many times (1-20)." },
      long: { type: "boolean", description: "key: a long press of one button." },
      text: { type: "string", description: "type: what to type, plain letters and digits." },
      submit: { type: "boolean", description: "type: submit the text afterwards." },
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
