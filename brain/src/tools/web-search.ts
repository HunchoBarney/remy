import { type Tool, webSearchTool } from "@openai/agents";
import type { Location } from "../location.ts";

export const WEB_SEARCH_GUIDE = `Questions about the world (weather, scores, news, prices, hours, quick facts that may have changed): use web_search and answer out loud in one or two short sentences, the answer first, then where it came from: "according to <site>", naming the site the fact came from ("according to weather.gov"). Every fact you take from the web names its site; when you can't tell where a fact came from, search again or leave it out. Keep the search's citations: their links are taken out before you're heard and shown as sources. A public fact you only read off a page on his screen gets found again with web_search and cited from that; never cite or pass on an address from his open tabs. No lists. Don't open a browser for these unless the person asks to see a page. Use the requesting device's locality when given for "here" or "near me". Follow a usable forecast note for local weather; otherwise search for the requested place or the device locality, and don't ask for a city you already have.`;

export const ERRAND_GUIDE = `Getting something done out in the world (renewing a registration, licence or passport, paying, disputing or cutting a bill, booking an appointment, cancelling a plan) or choosing something to buy: do the legwork, don't hand it back. Find the official page with web_search and say what it takes: where to do it, the fee, what he needs and any deadline, each with "according to <site>". Fees and prices change, so say they're as of today. Use what you already know about him (his state, his car, his plan) instead of asking, and ask only for what you can't find. For something to buy, give at most three options, each with its price, the store and its site. Then offer the next step you can take yourself: fill in the form on his Mac, open the best option, or add the deadline to his tasks. Submitting, paying, signing or cancelling still waits for his yes.`;

/** OpenAI's hosted web search: one search inside the model call, the least context that answers a spoken question. */
export function webSearch(timeZone: string, location?: Location): Tool {
  return webSearchTool({ searchContextSize: "low", userLocation: {
    type: "approximate", timezone: location?.tz ?? timeZone,
    ...(location ? { city: location.city, region: location.region,
      country: location.country && /^[A-Z]{2}$/.test(location.country) ? location.country : undefined } : {}),
  } });
}

/** A reply fit to be spoken: citations, links and markdown removed. */
export function spoken(reply: string): string {
  return reply
    .replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s*\(?https?:\/\/[^\s)]+\)?/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
