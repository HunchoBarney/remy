import { untrusted } from "./untrusted.ts";
import { simpleLane } from "./simple.ts";
import { WEATHER } from "./weather.ts";
import type { Place } from "./weather.ts";

export type Location = Place | { city: string; region?: string; country?: string; tz: string; source: "tz" };

const NAME = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,'’()·-]{0,99}$/u;
const name = (value: unknown) => typeof value === "string" && NAME.test(value.trim()) ? value.trim() : undefined;

export function timeZoneOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 100 || !/^[A-Za-z][\w+/-]*$/.test(value)) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

export function checkedPlace(value: unknown, source: Place["source"]): Place | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  const city = name(input.city), country = name(input.country), region = name(input.region), tz = timeZoneOf(input.tz);
  const { lat, lon } = input;
  if (!city || !country || typeof lat !== "number" || !Number.isFinite(lat) || Math.abs(lat) > 90
      || typeof lon !== "number" || !Number.isFinite(lon) || Math.abs(lon) > 180) return undefined;
  return { city, country, ...(region ? { region } : {}), ...(tz ? { tz } : {}), source,
    lat: source === "set" ? lat : Number(lat.toFixed(2)), lon: source === "set" ? lon : Number(lon.toFixed(2)) };
}

export function edgePlace(value: unknown): Place | undefined {
  if (!value || typeof value !== "object") return undefined;
  const cf = value as Record<string, unknown>;
  if (typeof cf.latitude !== "string" || !cf.latitude.trim() || typeof cf.longitude !== "string" || !cf.longitude.trim()) return undefined;
  return checkedPlace({ ...cf, lat: Number(cf.latitude), lon: Number(cf.longitude), tz: cf.timezone }, "ip");
}

const HERE = /\b(near (me|us|here|by)|nearby|(?:around|close to) (me|us|here)|where (am i|are we)|my (area|city|location|time[ -]?zone|local time)|local (time|time[ -]?zone)|(?:time|day|date) (?:is it )?here)\b|^what (?:time|day|date) is it[?.!\s]*$/i;
const WHEN = /\b(?:for|in|around|at) (?:today|tonight|tomorrow|this (?:morning|afternoon|evening|week|weekend)|the next (?:few )?(?:hours|days)|the morning|the afternoon|the evening|here)\b/gi;
const AT_TIME = /\bat (?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*[ap]m)?\b(?![\d:])|\bat (?:noon|midnight)\b/gi;
const ELSEWHERE = /\b(?:in|for|around|near|at|of|where|when) [\p{L}\d]/iu;
export function asksLocal(text: string): boolean {
  if (HERE.test(text.trim())) return true;
  if (!WEATHER.test(text)) return false;
  const untimed = text.replace(AT_TIME, "");
  return simpleLane(untimed) === "weather" ||
    (/^(?:can|could|please) (?:you )?(?:check|look up)\b/i.test(untimed.trim()) && !ELSEWHERE.test(untimed.replace(WHEN, "")));
}

export function requestLocation(mac: Place | undefined, ip: Place | undefined, set: Place | undefined, timeZone: string | undefined): Location | undefined {
  if (mac || ip || set) return mac ?? ip ?? set;
  const tz = timeZoneOf(timeZone);
  const match = tz?.match(/^(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/(?:[A-Za-z_]+\/)?([A-Za-z_]+)$/);
  const city = match?.[1]?.replaceAll("_", " ");
  if (tz && city) return { city, tz, source: "tz" };
}

export function locationNote(location: Location): string {
  const basis = location.source === "ip" ? "estimated from their internet connection"
    : location.source === "tz" ? "inferred from their device time zone (the city names the time zone, not necessarily where they are)"
    : location.source === "set" ? "set by the person" : "approximate from their device";
  return `Locality is ${basis}. For local requests such as “here” or “near me”, use this locality without asking for a city. If there is no usable forecast note, look up local weather with web_search. Honor any place the person explicitly names instead. Don't remember device locality or mention it unless useful to answer.\n`
    + untrusted("device locality", [location.city, location.region, location.country, location.tz].filter(Boolean).join(", "));
}
