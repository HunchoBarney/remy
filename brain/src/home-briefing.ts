import { isHomeBriefingOffer, type Suggestion } from "./suggest.ts";

export const LOCAL_SPEECH_CAPABILITY = "speech.local";
export const homeBriefingRequest = (text: string) => /^\s*(?:hey[,\s]+remy[,\s]+)?what should i know[?.!\s]*$/i.test(text);

export function homeBriefing(ranked: readonly Suggestion[], complete: boolean, localSpeech: boolean) {
  const offers = ranked.filter((item) => item.source?.length && isHomeBriefingOffer(item)).slice(0, 5);
  const ids = offers.map(({ id }) => id);
  if (!ids.length) return { ids, text: complete ? "I didn't find anything that needs your attention in Home."
    : "I haven't finished checking. You can see what I've found in Home." };
  const count = ids.length === 1 ? "one thing" : ids.length + " things";
  const text = !localSpeech ? "I found a few things for you in Home."
    : complete ? "I found " + count + " for you to check in Home."
    : "I found " + count + " so far. You can check Home while some results are unavailable.";
  return { ids, text };
}

/** A Mac that plays item speech on the Mac itself, bound to one reply, with expiry and Stop (docs/node-protocol.md). */
export const LOCAL_ITEM_SPEECH_CAPABILITY = "speech.items.v1";
/** How long a spoken briefing may wait on the Mac before it's stale and dropped. */
export const ITEM_SPEECH_TTL_MS = 60_000;
const ITEMS_SPOKEN = 3;
const NUMBERS = ["", "One thing", "Two things", "Three things", "Four things", "Five things"];

/** A title as a short spoken phrase: no markup, no booking or account codes, at most about a dozen words. */
export function spokenTitle(title: string): string {
  const plain = title.replace(/[#*_~`|<>[\]{}]/g, " ").replace(/\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9-]{5,}\b/g, " ")
    .replace(/\b\d{5,}\b/g, " ").replace(/\s*[-–—:.!?]+\s*$/g, "").replace(/\s+/g, " ").trim()
    .replace(/[\s,:#-]*\b(?:PNR|booking|confirmation|ref|reference|code|number|no)\b[\s:#.-]*$/i, "");
  if (plain.length <= 70) return plain;
  const cut = plain.slice(0, 70);
  return cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : 70).replace(/[,;:–—-]+$/, "") + "…";
}

/** The top Home offers, said by title, for a Mac that speaks them on device. Never put this text in a reply, transcript or history. */
export function spokenItems(ranked: readonly Suggestion[], complete: boolean, now: number) {
  const offers = ranked.filter((item) => item.source?.length && isHomeBriefingOffer(item)).slice(0, 5);
  const said = offers.slice(0, ITEMS_SPOKEN).map(({ title }) => spokenTitle(title)).filter(Boolean);
  if (!said.length) return undefined;
  const lead = NUMBERS[offers.length] ?? offers.length + " things";
  const list = said.length === 1 ? said[0] + "." : said.slice(0, -1).map((title, n) => (n ? "Then " : "First, ") + title + ".").join(" ") + " And " + said.at(-1) + ".";
  const more = offers.length > said.length ? " The rest are in Home." : "";
  const partial = complete ? "" : " I'm still checking, so there may be more.";
  return { mode: "items" as const, ids: offers.slice(0, said.length).map(({ id }) => id), text: lead + ". " + list + more + partial, expires_at: now + ITEM_SPEECH_TTL_MS };
}
