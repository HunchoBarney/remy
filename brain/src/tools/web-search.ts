import { type Tool, webSearchTool } from "@openai/agents";

export const WEB_SEARCH_GUIDE = `Questions about the world (weather somewhere else, scores, news, prices, hours, quick facts that may have changed): use web_search and answer out loud in one or two short sentences, the answer first, with no sources, links or lists. Don't open a browser for these unless the person asks to see a page. For "here" or "near me", use the place you remember for them, else their time zone's region. The weather where they are comes in a forecast note with their request: answer from it.`;

/** OpenAI's hosted web search: one search inside the model call, the least context that answers a spoken question. */
export function webSearch(timeZone: string): Tool {
  return webSearchTool({ searchContextSize: "low", userLocation: { type: "approximate", timezone: timeZone } });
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
