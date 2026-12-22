import { type Tool, webSearchTool } from "@openai/agents";
import type { Location } from "../location.ts";

export const WEB_SEARCH_GUIDE = `Questions about the world (weather, scores, news, prices, hours, quick facts that may have changed): use web_search and answer out loud in one or two short sentences, the answer first, then where it came from: "according to <site>", naming the site the fact came from ("according to weather.gov"). Every fact you take from the web names its site; when you can't tell where a fact came from, search again or leave it out. Keep the search's citations: their links are taken out before you're heard and shown as sources. A public fact you only read off a page on his screen gets found again with web_search and cited from that; never cite or pass on an address from his open tabs. No lists. Don't open a browser for these unless the person asks to see a page. Use the requesting device's locality when given for "here" or "near me". Follow a usable forecast note for local weather; otherwise search for the requested place or the device locality, and don't ask for a city you already have.`;

export const ERRAND_GUIDE = `When he asks for help with an errand (a renewal, bill, appointment or cancellation) or choosing what to buy, do the research now, not on a schedule. Find the official page with web_search. Use known facts to pick the right public information without asking again; keep private details out of web searches. Lead with what matters to him (where, cost, requirements or deadline), name each fact's source with "according to <site>", and say fees and prices are as of today. For purchases, give at most three options with their prices and stores, best first. Keep it to one or two short sentences, no lists: include only what fits and offer the next safe step you can take (prepare the form, open the option or add the deadline), not homework for him. When he asks you to act, follow the existing consent rules. Before submitting, paying, buying, booking, signing or cancelling, get his explicit yes for that step through the confirmation flow; if there's no confirmation flow for it, stop at preparation.`;

/** OpenAI's hosted web search: one search inside the model call, the least context that answers a spoken question. */
export function webSearch(timeZone: string, location?: Location): Tool {
  return webSearchTool({ searchContextSize: "low", userLocation: {
    type: "approximate", timezone: location?.tz ?? timeZone,
    ...(location ? { city: location.city, region: location.region,
      country: location.country && /^[A-Z]{2}$/.test(location.country) ? location.country : undefined } : {}),
  } });
}

/** A reply fit to be spoken: citations, links and markdown removed. */
export const spoken = (reply: string) => written(reply).replace(/\s+/g, " ");

const uncited = (reply: string) => reply.replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, "");
/** The answer as its Markdown, without citations, which travel as sources. */
export const markdown = (reply: string) => uncited(reply).replaceAll("\r\n", "\n").trim();

/** The part of an answer written so far, without a citation that isn't finished. */
export const unfinished = (reply: string) => markdown(reply.replace(/\s*\(\[[^)]*$/, ""));

/** The same for an answer he reads: its lists and paragraphs keep their lines. */
export function written(reply: string): string {
  return uncited(reply)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s*\(?https?:\/\/[^\s)]+\)?/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
