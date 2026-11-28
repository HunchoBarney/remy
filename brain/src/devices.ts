/**
 * Several devices in one home (docs/node-protocol.md): what each node says it is at hello, the prefix its tools carry
 * when other devices are online, and which device a request names ("on my PC").
 */

export type Kind = "mac" | "windows" | "tv" | "ios";

/** Each kind's tool prefix, the short word the person and Remy use for it, and its system. */
export const KIND: Record<Kind, { prefix: string; label: string; os: string }> = {
  mac: { prefix: "mac", label: "Mac", os: "macOS" },
  windows: { prefix: "pc", label: "PC", os: "Windows" },
  tv: { prefix: "tv", label: "TV", os: "TV" },
  ios: { prefix: "iphone", label: "iPhone", os: "iOS" },
};

/** The kinds the Mac can also reach itself (iPhone Mirroring, the Fire TV over adb), so naming one that isn't connected isn't an error. */
const MAC_REACHES = new Set<Kind>(["tv", "ios"]);

/** How many of another device's tools the agent sees, and how much of each description: they go in every call's prompt. */
export const DEVICE_TOOLS = 16;
export const DEVICE_TOOL_DESCRIPTION = 200;
/** A tool name the model's API still takes once it carries a prefix. */
export const TOOL_NAME = /^[A-Za-z0-9_-]{1,48}$/;

/** A connected node as one request sees the home: its socket's connection id, what it is, and its tool prefix. */
export interface Device {
  conn: string;
  kind: Kind;
  name: string;
  prefix: string;
  label: string;
}

/**
 * The device a hello describes. Today's Mac sends device: "mac", or nothing, and stays a Mac; a node of another kind
 * sends {kind, name}. Undefined for a kind the brain doesn't know. The name is the person's own, cut to 40 characters.
 */
export function deviceOf(device: unknown): { kind: Kind; name: string } | undefined {
  if (device === undefined || device === null || typeof device === "string") return { kind: "mac", name: KIND.mac.label };
  if (typeof device !== "object") return undefined;
  const { kind, name } = device as { kind?: unknown; name?: unknown };
  if (kind !== "mac" && kind !== "windows" && kind !== "tv" && kind !== "ios") return undefined;
  const clean = typeof name === "string" ? name.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40) : "";
  return { kind, name: clean || KIND[kind].label };
}

/** The devices online in the order they connected, each with its prefix: mac, pc, tv, and mac2 or pc2 for a second of a kind. */
export function prefixed(online: { conn: string; kind: Kind; name: string }[]): Device[] {
  const seen: Partial<Record<Kind, number>> = {};
  return online.map((device) => {
    const n = (seen[device.kind] = (seen[device.kind] ?? 0) + 1);
    return { ...device, prefix: KIND[device.kind].prefix + (n > 1 ? String(n) : ""), label: KIND[device.kind].label };
  });
}

const SAID: Record<Kind, RegExp> = {
  windows: /\b(?:on|in|to|at|from|using)\s+(?:my|the|his)\s+(?:windows\s+)?pc\b|\bon\s+windows\b/i,
  mac: /\b(?:on|in|to|at|from|using)\s+(?:my|the|this)\s+(?:mac(?:book)?(?:\s+(?:pro|air))?|laptop)\b/i,
  tv: /\b(?:on|to)\s+(?:my|the)\s+(?:fire\s?)?(?:tv|television)\b/i,
  ios: /\b(?:on|in|to|from|using)\s+(?:my|the)\s+(?:iphone|phone)\b/i,
};

/** The kind of device a request names ("on my PC", "on the Mac"), if any. */
export function namedKind(text: string): Kind | undefined {
  return (Object.keys(SAID) as Kind[]).find((kind) => SAID[kind].test(text));
}

/** The request without the words that name a device, for its run's label ("on my PC open Chrome" is the Chrome one). */
export const withoutDevice = (text: string) => (Object.values(SAID) as RegExp[]).reduce((said, words) => said.replace(new RegExp(words.source, "gi"), " "), text).replace(/\s+/g, " ").trim();

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The online device a request names, by its own name ("on Karanvir's PC") or by its kind; undefined when it names none. */
export function named(text: string, devices: Device[]): Device | undefined {
  const lower = text.toLowerCase();
  const byName = devices.find((device) => device.name.length > 3
    && new RegExp("\\b(?:on|in|to|at|from)\\s+(?:my\\s+|the\\s+)?" + escaped(device.name.toLowerCase()) + "(?![\\w'])").test(lower));
  if (byName) return byName;
  const kind = namedKind(text);
  return kind ? devices.find((device) => device.kind === kind) : undefined;
}

/**
 * What the agent is told about the other devices, in the request's note and never in the cached instructions: which
 * are online and their prefixes, and where to act. Empty with one device online, unless he named one that isn't connected.
 */
export function deviceNote(text: string, requester: Device, others: Device[]): string {
  const here = requester.kind === "mac" ? ""
    : "He's talking to his " + requester.label + " (" + KIND[requester.kind].os + "): act on it with its own tools; the Mac tools your instructions name don't exist there. ";
  const target = named(text, [requester, ...others]);
  const kind = namedKind(text);
  const missing = !target && kind && kind !== requester.kind && !(requester.kind === "mac" && MAC_REACHES.has(kind))
    ? "He named his " + KIND[kind].label + ", but it isn't connected to Remy right now: say so, and don't do it on another device." : "";
  if (!others.length) return here + missing;
  const list = others.map((device) => device.name + " (" + KIND[device.kind].os + "; its tools start with " + device.prefix + "__)").join(", ");
  const where = target && target !== requester
    ? "He named the " + target.label + ": do this on the " + target.label + " with " + target.prefix + "__ tools only, not on the " + requester.label + "."
    : missing || "When he doesn't name a device, act on the " + requester.label + " he's talking to.";
  return here + "Devices online: the " + requester.label + " he's talking to (your usual tools) and " + list + ". " + where
    + " A send, pay or delete on a device is asked and answered on that device itself.";
}
