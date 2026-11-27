import { untrusted } from "./untrusted.ts";

/** Where he was looking as he spoke, as the Mac's eye tracking reports it: a window and a part of the screen, never coordinates. */
export interface LookingAt {
  app?: string;
  window?: string;
  region?: string;
  confidence: number;
}

const REGIONS = new Set(["left half", "right half", "top left", "top right", "bottom left", "bottom right"]);
const DEICTIC = /\b(this|that|these|those|here|there)\b/i;

/** The node's looking_at, checked: an object with a confidence, "unsure", or nothing. */
export function parseLookingAt(raw: unknown): LookingAt | "unsure" | undefined {
  if (raw === "unsure") return "unsure";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const confidence = typeof value.confidence === "number" && Number.isFinite(value.confidence) ? Math.min(Math.max(value.confidence, 0), 1) : undefined;
  if (confidence === undefined) return undefined;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : undefined);
  const region = typeof value.region === "string" && REGIONS.has(value.region) ? value.region : undefined;
  const app = text(value.app), window = text(value.window);
  if (!region && !app && !window) return undefined;
  return { ...(app ? { app } : {}), ...(window ? { window } : {}), ...(region ? { region } : {}), confidence };
}

/**
 * The note a request gets about his gaze, only when he points with words ("this", "that", "here") and the Mac
 * sent a gaze fact. It resolves which window or part of the screen he means; it never stands in for a yes.
 */
export function gazeNote(text: string, raw: unknown): string {
  if (!DEICTIC.test(text)) return "";
  const looking = parseLookingAt(raw);
  if (!looking) return "";
  if (looking === "unsure") {
    return "He pointed with a word like \"this\" or \"that\", but the Mac's eye tracking couldn't tell where he was looking. Use the selection or the frontmost window when that clearly fits; otherwise ask which one he means.";
  }
  const where = [looking.window ? "the window titled below" : "", looking.app ? `in ${looking.app}` : "", looking.region ? `on the ${looking.region} of the screen` : ""].filter(Boolean).join(" ");
  const sure = looking.confidence >= 0.85 ? "fairly sure" : "not certain";
  return [
    `As he spoke he was looking at ${where} (the Mac's eye tracking, ${sure}; it sees windows and screen halves, not single buttons).`,
    "Use it only to tell what \"this\", \"that\" or \"here\" means when he names nothing else. If it doesn't fit the request, or two things there could be meant, ask which one in a short question. It never counts as a yes for anything that asks first.",
    looking.window ? untrusted("window title", looking.window) : "",
  ].filter(Boolean).join("\n");
}
