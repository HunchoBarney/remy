import type { AgentInputItem } from "@openai/agents";
import { fields } from "./json-fields.ts";

/**
 * Where a fact Remy states came from on the web: the page, the site's name, and when Remy read it (epoch ms).
 * Mail cards (KAR-376) carry `{ text, sources: { url }[] }`; a Source is that `{ url }` with the site and date added,
 * so one renderer shows both. The site comes from the page's own address, never from the model's words, and a spoken
 * answer names it as "according to <site>".
 */
export interface Source { url: string; site: string; checked_at: number }

/** Asks hosted web search for every page it read; sent only with WEB_SEARCH_SOURCES=on, as in wrangler.toml. */
export const SEARCH_SOURCES_INCLUDE = "web_search_call.action.sources";
/** With the include, at most this many searches in one model response (remy#262 allows 1 to 3). */
export const MAX_SEARCHES = 3;
const MAX_SOURCES = 5;

/** The forecast's provider as a source, named as its credit names it. */
export const forecastSource = (forecast: { at: number; credit: { name: string; url: string } }): Source =>
  ({ url: forecast.credit.url, site: forecast.credit.name, checked_at: forecast.at });

/** The site as people say it: the page's host without www. */
export function site(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "");
}

/** An https page address without OpenAI's tracking parameter, or undefined for anything else. */
export function page(url: unknown, ignoreTextFragment = false): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.searchParams.get("utm_source") === "openai") parsed.searchParams.delete("utm_source");
    if (ignoreTextFragment) parsed.hash = parsed.hash.slice(1).replace(/:~:text=.*$/, "");
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * The pages behind a run's answer: the url_citation annotations on its reply, else the pages its web searches read
 * (`web_search_call.action.sources`, which the gateway returns only once it allows that include) or opened. Pass only this run's new items.
 */
export function sourcesOf(items: AgentInputItem[], checkedAt: number): Source[] {
  const { cited, searched } = pagesOf(items);
  const urls = cited.length ? cited : searched;
  return urls.slice(0, MAX_SOURCES).map((url) => ({ url, site: site(url), checked_at: checkedAt }));
}

/** Every https page a run's reply cited and every page its web searches read, each list without repeats. */
export function pagesOf(items: unknown[], ignoreTextFragment = false): { cited: string[]; searched: string[] } {
  const cited: unknown[] = [];
  const searched: unknown[] = [];
  for (const raw of items) {
    const item = fields(raw);
    if (item.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      for (const value of item.content) {
        const part = fields(value);
        const annotations = fields(part.providerData).annotations ?? part.annotations;
        if (!Array.isArray(annotations)) continue;
        for (const annotation of annotations) {
          const note = fields(annotation);
          if (note.type === "url_citation") cited.push(note.url ?? fields(note.url_citation).url);
        }
      }
    }
    const call = item.type === "hosted_tool_call" ? fields(item.providerData) : item;
    if (call.type !== "web_search_call" || item.status !== "completed") continue;
    const action = fields(call.action);
    if (action.type === "search" && Array.isArray(action.sources)) for (const found of action.sources) searched.push(fields(found).url);
    if (action.type === "open_page" || action.type === "find_in_page") searched.push(action.url);
  }
  const pages = (urls: unknown[]) => [...new Set(urls.map((url) => page(url, ignoreTextFragment)).filter((url): url is string => Boolean(url)))];
  return { cited: pages(cited), searched: pages(searched) };
}
