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
