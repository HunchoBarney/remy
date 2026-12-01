import { CALENDAR_CONNECT_RULE, isHomeBriefingOffer, type Suggestion } from "./suggest.ts";

export const LOCAL_SPEECH_CAPABILITY = "speech.local";
export const homeBriefingRequest = (text: string) => /^\s*(?:hey[,\s]+remy[,\s]+)?what should i know[?.!\s]*$/i.test(text);

export type BriefingSpeech = { mode: "item"; text: string; top: string } | { mode: "count"; text: string };

const verifiedLine = /^(?:(?:Confirmed flight on|Confirmed booking for|Invitation for) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12]\d|3[01])\.|A shipment is in transit\.)(?=\s|$)/;

export function homeBriefing(ranked: readonly Suggestion[], complete: boolean, localSpeech: boolean) {
  const offers = ranked.filter((item) => item.source?.length && isHomeBriefingOffer(item)).slice(0, 5);
  const ids = offers.map(({ id }) => id);
  const [top] = offers;
  if (!top) return { ids, text: complete ? "I didn't find anything that needs your attention in Home."
    : "I haven't finished checking. You can see what I've found in Home." };
  const count = ids.length === 1 ? "one thing" : ids.length + " things";
  const text = !localSpeech ? "I found a few things for you in Home."
    : complete ? "I found " + count + " for you to check in Home."
    : "I found " + count + " so far. You can check Home while some results are unavailable.";
  const verifiedMail = top.mail_local && top.mail_actions?.some(({ kind }) => kind === "calendar" || kind === "rsvp" || kind === "tracking")
    && !top.mail_actions.some(({ kind }) => kind === "draft_reply" || kind === "reminder");
  const item = complete && localSpeech && (verifiedMail || top.rule.id === CALENDAR_CONNECT_RULE.id) ? verifiedLine.exec(top.detail ?? "")?.[0] : undefined;
  const speak: BriefingSpeech = item ? { mode: "item", text: item, top: top.id } : { mode: "count", text };
  return { ids, text, speak };
}
