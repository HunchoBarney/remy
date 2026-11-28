import { untrusted } from "./untrusted.ts";

/** Something on screen his gaze snapped to: a pressable element of the window, or a line of text read off it. */
export interface GazeTarget {
  role: string;
  label: string;
  element_token?: string;
  /** The badge number, when the Mac numbered a few. */
  n?: number;
  confidence?: number;
}

/** Where he was looking as he spoke, as the Mac's eye tracking reports it: a window, a part of the screen and, when he pointed, the target it snapped to. Never raw coordinates. */
export interface LookingAt {
  app?: string;
  window?: string;
  region?: string;
  confidence: number;
  pid?: number;
  window_id?: number;
  target?: GazeTarget;
  /** Numbered badges the Mac put on the few targets his gaze fell between. */
  candidates?: GazeTarget[];
  /** The badge he picked, answering "which one". */
  picked?: number;
}

/**
 * Which eye-tracking features a home's Mac gets. The owner always gets both. Testers get what the GAZE var allows:
 * "windows" (window- and half-level gaze), "buttons" (snapping to buttons too), or nothing by default, so the
 * owner test's result ships by changing a var, not code.
 */
export function gazeFeatures(owner: boolean, mode: string | undefined): string[] {
  if (owner || mode === "buttons") return ["eyes", "eyes.buttons"];
  return mode === "windows" ? ["eyes"] : [];
}

const REGIONS = new Set(["left half", "right half", "top left", "top right", "bottom left", "bottom right"]);
const DEICTIC = /\b(this|that|these|those|here|there)\b/i;

const text = (v: unknown, max = 120) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const id = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 && v < 2 ** 31 ? v : undefined);

function parseTarget(raw: unknown): GazeTarget | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const role = typeof value.role === "string" && /^[a-z]{1,30}$/.test(value.role) ? value.role : undefined;
  const label = typeof value.label === "string" ? value.label.trim().slice(0, 120) : undefined;
  if (!role || label === undefined) return undefined;
  const token = typeof value.element_token === "string" && /^[\w-]{1,40}:\d{1,7}$/.test(value.element_token) ? value.element_token : undefined;
  const n = typeof value.n === "number" && Number.isInteger(value.n) && value.n >= 1 && value.n <= 4 ? value.n : undefined;
  const confidence = typeof value.confidence === "number" && Number.isFinite(value.confidence) ? Math.min(Math.max(value.confidence, 0), 1) : undefined;
  return { role, label, ...(token ? { element_token: token } : {}), ...(n ? { n } : {}), ...(confidence !== undefined ? { confidence } : {}) };
}

/** The node's looking_at, checked: an object with a confidence, "unsure", or nothing. */
export function parseLookingAt(raw: unknown): LookingAt | "unsure" | undefined {
  if (raw === "unsure") return "unsure";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const confidence = typeof value.confidence === "number" && Number.isFinite(value.confidence) ? Math.min(Math.max(value.confidence, 0), 1) : undefined;
  if (confidence === undefined) return undefined;
  const region = typeof value.region === "string" && REGIONS.has(value.region) ? value.region : undefined;
  const app = text(value.app), window = text(value.window);
  if (!region && !app && !window) return undefined;
  const pid = id(value.pid), windowId = id(value.window_id);
  const target = parseTarget(value.target);
  const candidates = Array.isArray(value.candidates) ? value.candidates.slice(0, 4).map(parseTarget).filter((t): t is GazeTarget => !!t && !!t.n) : [];
  const picked = target?.n !== undefined && value.picked === target.n ? target.n : undefined;
  return {
    ...(app ? { app } : {}), ...(window ? { window } : {}), ...(region ? { region } : {}), confidence,
    ...(pid && windowId ? { pid, window_id: windowId } : {}),
    ...(target ? { target } : {}), ...(candidates.length > 1 && !target ? { candidates } : {}), ...(picked ? { picked } : {}),
  };
}

function describe(target: GazeTarget): string {
  const how = target.element_token ? `element_token ${target.element_token}` : "no element token: it's text read off the screen, so find that text in the window and click it";
  return `${target.n ? `target ${target.n}, ` : ""}a ${target.role === "text" ? "line of text" : target.role} (${how})`;
}

/** The labels, which are screen text, go only inside the untrusted wrapper. */
function labels(targets: GazeTarget[]): string {
  const lines = targets.map((t, i) => `${t.n ?? (targets.length > 1 ? i + 1 : "target")}: ${t.label || "(no label)"}`);
  return untrusted("screen labels", lines.join("\n"));
}

/**
 * The note a request gets about his gaze: when he points with words ("this", "that", "here"), or when he picks one
 * of the numbered badges. It resolves which window, button or text he means; it never stands in for a yes.
 */
export function gazeNote(said: string, raw: unknown): string {
  const looking = parseLookingAt(raw);
  if (!looking) return "";
  if (looking !== "unsure" && looking.picked && looking.target) {
    return [
      `He answered "which one" by picking badge ${looking.picked}: ${describe(looking.target)}${looking.pid ? ` in pid ${looking.pid}, window_id ${looking.window_id}` : ""}.`,
      "Carry out the request he was pointing with on that target. Picking it is not a yes: anything that asks first still asks.",
      labels([looking.target]),
    ].join("\n");
  }
  if (!DEICTIC.test(said) && (looking === "unsure" || (!looking.target && !looking.candidates))) return "";
  if (looking === "unsure") {
    return "He pointed with a word like \"this\" or \"that\", but the Mac's eye tracking couldn't tell where he was looking. Use the selection or the frontmost window when that clearly fits; otherwise ask which one he means.";
  }
  const where = [looking.window ? "the window titled below" : "", looking.app ? `in ${looking.app}` : "", looking.region ? `on the ${looking.region} of the screen` : ""].filter(Boolean).join(" ");
  const sure = looking.confidence >= 0.85 ? "fairly sure" : "not certain";
  const lines = [`As he spoke he was looking at ${where} (the Mac's eye tracking, ${sure}).`];
  const inWindow = looking.pid ? ` (pid ${looking.pid}, window_id ${looking.window_id})` : "";
  if (looking.target) {
    lines.push(
      `His gaze snapped to ${describe(looking.target)} in that window${inWindow}. When "this" or "that" means something to press, open or type into, or he names it, it's that target.`,
      "If it doesn't fit what he asked, ask which one in a short question. It never counts as a yes for anything that asks first.",
    );
  } else if (looking.candidates) {
    lines.push(
      `His gaze fell between ${looking.candidates.length} targets in that window${inWindow}, and the Mac put numbered badges on them: ${looking.candidates.map((c) => `${c.n}, ${describe(c)}`).join("; ")}.`,
      `Don't act yet. Ask him which number in a few words, like "Which one, 1 to ${looking.candidates.length}?". He can also say "next" to step through them.`,
    );
  } else {
    lines.push("Use it only to tell what \"this\", \"that\" or \"here\" means when he names nothing else. If it doesn't fit the request, or two things there could be meant, ask which one in a short question. It never counts as a yes for anything that asks first.");
  }
  if (looking.window) lines.push(untrusted("window title", looking.window));
  const shown = looking.target ? [looking.target] : looking.candidates ?? [];
  if (shown.length) lines.push(labels(shown));
  return lines.join("\n");
}
