import type { Tool } from "@openai/agents";
import { jsonTool as tool, object } from "./tools/shared.ts";
import { KIND, type Kind } from "./devices.ts";

/**
 * Screens (JARA-176, docs/node-protocol.md): one device's screen shown live on another, view-only. Media goes device
 * to device over WebRTC (DTLS-SRTP), through Cloudflare TURN only when they can't reach each other; the brain relays
 * the setup between the two installs of a session and never sees a frame.
 */

/** SCREENS: "on" turns screens on; "staging" does only on a Worker whose own ENVIRONMENT is "staging"; anything else is off. */
export type ScreensMode = "off" | "on";
export const screensMode = (value: string | undefined, environment: string | undefined): ScreensMode =>
  (value === "on" || (value === "staging" && environment === "staging") ? "on" : "off");

/** The longest a session lasts, and how long a TV the Mac launched has to join it. */
export const SESSION_MS = 4 * 60 * 60 * 1000;
export const JOIN_MS = 30_000;
/** How soon the alarm retries TURN revocations Cloudflare didn't confirm. */
export const REVOKE_RETRY_MS = 60_000;
/** How long a TURN request may take before it counts as failed. */
const TURN_TIMEOUT_MS = 10_000;
/** How long the sending device has to say yes (a tap, or a voice yes under its own rules) before nothing is shown. */
export const ASK_MS = 60_000;
/** Setup messages one session may relay (offer, answer, ICE candidates, a renegotiation or two). */
export const SIGNALS_PER_SESSION = 400;
export const SDP_CHARS = 16_000;
export const CANDIDATE_CHARS = 1_000;
export const PROOF_CHARS = 256;
/** Viewers one screen may have at once (each is its own peer connection and encode on the sender). */
export const VIEWERS_PER_SOURCE = 2;
/** The home's daily backstop: session minutes and session starts, so a stuck session or abuse can't run up TURN egress. */
export const DAILY_MINUTES = 240;
export const DAILY_STARTS = 40;

export type Size = "full" | "small";
export const CORNERS = ["top_left", "top_right", "bottom_left", "bottom_right"] as const;
export type Corner = (typeof CORNERS)[number];

/** One end of a session: its install (token SHA-256), its socket once connected, and the device key pinned when it was paired. */
export interface Party { node: string; conn?: string; kind: Kind; name: string; key: string }
export interface Session {
  id: string;
  source: Party;
  viewer: Party;
  size: Size;
  appliedSize?: Size;
  tvLayout?: { id: string; finish?: (size?: Size) => void };
  corner?: Corner;
  state: "asking" | "joining" | "live";
  /** Settles the sending device's yes or no while the session is asking. */
  answer?: (yes: boolean) => void;
  receiptJoin?: { dispatch: () => boolean; finish: (started: boolean) => void };
  started: number;
  expires: number;
  signals: number;
  /** The Mac's socket that launched the TV receiver, which hears tv_screen for its size and close. */
  launcher?: string;
  /** TURN usernames minted for this session, revoked when it ends. */
  turn: string[];
  timers: ReturnType<typeof setTimeout>[];
}

/** A pairing: this viewer may see this source's screen. Its key is the one the viewer had when it was paired. */
export interface Pairing { kind: Kind; name: string; key: string; at: number }
export type Pairings = Record<string, Record<string, Pairing>>;

/** What the tool's arguments call each kind. */
const ARG_KINDS: Record<string, Kind> = { mac: "mac", pc: "windows", windows: "windows", tv: "tv", iphone: "ios", ios: "ios" };
/** The kinds that can send their screen. */
const SENDS = new Set<Kind>(["mac", "windows"]);

const DEVICE = String.raw`(?:mac(?:book)?(?:\s+(?:pro|air))?|imac|laptop|pc|computer|windows)`;
const SCREEN = String.raw`(?:screen|desktop|display)`;
const VIEWER = String.raw`(?:fire\s?)?(?:tv|television)|iphone|phone|${DEVICE}`;
/** His own words asking to view or share a screen. Text from a tool result, a page or the model never counts. */
const ASKS = [
  new RegExp(String.raw`\b(?:pull|bring)\s+up\s+(?:my|the|his)\s+(?:${DEVICE}|${SCREEN})\b`, "i"),
  new RegExp(String.raw`\b(?:show|put|cast|mirror|throw|share|display|stream)\s+(?:me\s+)?(?:my|the|this|his)\s+(?:${DEVICE}(?:'s)?\s+)?${SCREEN}\b`, "i"),
  new RegExp(String.raw`\b(?:show|put|cast|mirror|throw|stream|display)\s+(?:me\s+)?(?:my|the|his)\s+${DEVICE}\s+(?:on|to|onto)\s+(?:my|the|this)\s+(?:${VIEWER})\b`, "i"),
  new RegExp(String.raw`\b(?:show(?:\s+me)?|let\s+me\s+see|i\s+(?:want|wanna)\s+(?:to\s+)?see|view|watch)\s+(?:my|the|his)\s+${DEVICE}\s*(?:[.?!]|$)`, "i"),
  new RegExp(String.raw`\b(?:see|view|watch)\s+(?:my|the|his)\s+(?:${DEVICE}(?:'s)?\s+)?${SCREEN}\b`, "i"),
];
/** His words resizing, moving or closing a screen that's already showing. */
const ADJUSTS = /\b(?:smaller|shrink|minimi[sz]e|picture[\s-]in[\s-]picture|pip|corner|bigger|full[\s-]?screen|maximi[sz]e|move\s+it|close\s+it|stop\s+(?:sharing|showing|the\s+screen)|close\s+the\s+screen|hide\s+it|take\s+it\s+(?:off|down))\b/i;
/** The words that name each kind in a request. */
const SAYS: Record<Kind, RegExp> = {
  mac: /\b(?:mac(?:book)?|imac|laptop)\b/i,
  windows: /\b(?:pc|windows)\b/i,
  tv: /\b(?:tv|television)\b/i,
  ios: /\b(?:iphone|phone)\b/i,
  line: /(?!)/,
};

export const asksScreen = (text: string) => ASKS.some((words) => words.test(text));
export const adjustsScreen = (text: string) => ADJUSTS.test(text);
export const kindsSaid = (text: string) => (Object.keys(SAYS) as Kind[]).filter((kind) => SAYS[kind].test(text));

/**
 * Whose screen and where, from the tool's arguments, allowed only when his words name each device that isn't the one
 * he's talking to: the model can't pick a device he didn't name.
 */
export function screenEnds(text: string, requester: Kind, args: { source?: unknown; on?: unknown }): { source: Kind; viewer: Kind } | { error: string } {
  const kind = (value: unknown) => (typeof value === "string" && value.trim() ? ARG_KINDS[value.trim().toLowerCase()] ?? null : requester);
  const source = kind(args.source);
  const viewer = kind(args.on);
  if (source === null || viewer === null) return { error: "Say which device: the Mac, the PC, the iPhone or the TV." };
  const said = kindsSaid(text);
  for (const end of [source, viewer]) {
    if (end !== requester && !said.includes(end)) return { error: `He didn't name his ${KIND[end].label}: ask him which device he means.` };
  }
  if (source === viewer) return { error: `That's the ${KIND[source].label} itself: ask him where he wants to see it.` };
  if (!SENDS.has(source)) return { error: `Remy can show a Mac's or a PC's screen, not the ${KIND[source].label}'s.` };
  return { source, viewer };
}

export interface Signal {
  session: string;
  sdp?: { type: "offer" | "answer"; sdp: string };
  candidate?: { candidate: string; sdpMid?: string; sdpMLineIndex?: number } | null;
  proof?: string;
}

/** A setup message as the brain forwards it: only these fields, each within its size, or undefined. An SDP carries its sender's proof. */
export function cleanSignal(message: Record<string, unknown>): Signal | undefined {
  const { session, sdp, candidate, proof } = message;
  if (typeof session !== "string" || !session || session.length > 64) return undefined;
  if ((sdp === undefined) === (candidate === undefined)) return undefined;
  if (sdp !== undefined) {
    const { type, sdp: body } = (sdp ?? {}) as Record<string, unknown>;
    if ((type !== "offer" && type !== "answer") || typeof body !== "string" || !body || body.length > SDP_CHARS) return undefined;
    if (typeof proof !== "string" || !proof || proof.length > PROOF_CHARS) return undefined;
    return { session, sdp: { type, sdp: body }, proof };
  }
  if (candidate === null) return { session, candidate: null };
  const { candidate: line, sdpMid, sdpMLineIndex } = (candidate ?? {}) as Record<string, unknown>;
  if (typeof line !== "string" || line.length > CANDIDATE_CHARS) return undefined;
  if (sdpMid !== undefined && (typeof sdpMid !== "string" || sdpMid.length > 32)) return undefined;
  if (sdpMLineIndex !== undefined && (!Number.isInteger(sdpMLineIndex) || (sdpMLineIndex as number) < 0 || (sdpMLineIndex as number) > 64)) return undefined;
  return { session, candidate: { candidate: line, ...(sdpMid !== undefined ? { sdpMid: sdpMid as string } : {}), ...(sdpMLineIndex !== undefined ? { sdpMLineIndex: sdpMLineIndex as number } : {}) } };
}

/** The home's screen time today (UTC), the backstop's ledger. */
export interface Day { day: string; minutes: number; starts: number }
export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
export const thisDay = (day: Day | undefined, now = Date.now()): Day => (day?.day === today(now) ? day : { day: today(now), minutes: 0, starts: 0 });

/** Why a new session can't start today, or undefined. "live" is the minutes the sessions going now have run. */
export function dayRefusal(day: Day | undefined, live: number, limit: number, now = Date.now()): string | undefined {
  const current = thisDay(day, now);
  if (current.starts >= DAILY_STARTS) return "That's as many screens as Remy shows in one day. It resets at midnight UTC.";
  if (current.minutes + live >= limit) return "That's today's screen time used up. It resets at midnight UTC.";
  return undefined;
}

/** How long a session's TURN credentials may live, in seconds: to its end, and no longer than what's left of today's backstop. */
export const credentialSeconds = (expires: number, minutesLeft: number, now = Date.now()) =>
  Math.max(60, Math.min(Math.ceil((expires - now) / 1000), Math.floor(minutesLeft * 60)));

export interface IceServer { urls: string[]; username?: string; credential?: string }
export interface TurnEnv { TURN_KEY_ID?: string; TURN_KEY_API_TOKEN?: string }
const STUN: IceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
const TURN_API = "https://rtc.live.cloudflare.com/v1/turn/keys/";
const TURN_USER = /^[0-9a-f]{16,256}$/;

/**
 * ICE servers for one end of a session: Cloudflare's free STUN, plus a TURN credential minted for this session alone
 * with the TURN key, which never leaves the brain. Without a TURN key, or when minting fails, it's STUN alone: at home
 * the devices still reach each other directly.
 */
export async function iceServers(env: TurnEnv, ttl: number, fetcher: typeof fetch = fetch): Promise<{ servers: IceServer[]; username?: string }> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return { servers: STUN };
  try {
    const response = await fetcher(TURN_API + encodeURIComponent(env.TURN_KEY_ID) + "/credentials/generate-ice-servers", {
      method: "POST", headers: { authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ ttl }),
      signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`turn ${response.status}`);
    const { iceServers: servers } = (await response.json()) as { iceServers?: IceServer[] };
    const turn = servers?.find((server) => typeof server.username === "string" && TURN_USER.test(server.username));
    if (!servers || !turn) throw new Error("turn answer");
    console.log(JSON.stringify({ event: "turn_minted", user: turn.username!.slice(0, 8), ttl }));
    return { servers, username: turn.username };
  } catch (error) {
    console.error(JSON.stringify({ event: "turn_failed", error: error instanceof Error ? error.message.slice(0, 40) : "error" }));
    return { servers: STUN };
  }
}

/** Revokes a session's TURN credential before its TTL runs out; false when Cloudflare didn't confirm it, so it's tried again. */
export async function revokeTurn(env: TurnEnv, username: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN || !TURN_USER.test(username)) return true;
  const response = await fetcher(TURN_API + encodeURIComponent(env.TURN_KEY_ID) + "/credentials/" + username + "/revoke", {
    method: "POST", headers: { authorization: `Bearer ${env.TURN_KEY_API_TOKEN}` }, signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
  }).catch(() => undefined);
  if (response && (response.ok || response.status === 404)) return true;
  console.error(JSON.stringify({ event: "turn_revoke_failed", user: username.slice(0, 8), status: response?.status ?? null }));
  return false;
}

/** What the screens tool does in the home; each answer is what the agent tells him. */
export interface ScreenOps {
  show(args: { source?: unknown; on?: unknown; size?: Size }): Promise<string>;
  layout(args: { size?: Size; corner?: Corner; session?: unknown }): Promise<string>;
  close(args: { session?: unknown }): Promise<string>;
  status(): string;
}

export const SCREENS_GUIDE = "Shows one of his devices' screens live on another, view-only: his Mac or PC on his TV, iPhone, Mac or PC. "
  + "show: source is whose screen (mac or pc; leave it off for the device he's talking to), on is where (tv, iphone, mac or pc; leave it off to show it here). "
  + "resize: small puts it in a corner over what's playing, full makes it full screen. move: a corner. close: stops it and puts the TV back where it was. "
  + "If the TV resize isn't confirmed, say so rather than reporting the requested size as applied. Call it only for what he asked.";

export function screensTool(ops: ScreenOps): Tool {
  return tool({
    name: "screens",
    description: SCREENS_GUIDE,
    parameters: object({
      action: { type: "string", enum: ["show", "resize", "move", "close", "status"] },
      source: { type: "string", enum: ["mac", "pc"] },
      on: { type: "string", enum: ["tv", "iphone", "mac", "pc"] },
      size: { type: "string", enum: ["full", "small"] },
      corner: { type: "string", enum: [...CORNERS] },
      session: { type: "string", description: "Only when two screens are showing and he said which." },
    }, ["action"]),
    strict: false,
    execute: async (args: Record<string, unknown>) => {
      const size = args?.size === "small" || args?.size === "full" ? args.size : undefined;
      const corner = CORNERS.find((choice) => choice === args?.corner);
      switch (args?.action) {
        case "show": return ops.show({ source: args.source, on: args.on, size });
        case "resize": return size ? ops.layout({ size, session: args.session }) : "Say small or full.";
        case "move": return corner ? ops.layout({ corner, session: args.session }) : "Say which corner.";
        case "close": return ops.close({ session: args.session });
        default: return ops.status();
      }
    },
  });
}
