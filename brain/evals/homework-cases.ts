/**
 * KAR-381: "homework vs done" and "sourced vs unsourced". Synthetic asks only, against the fake world (world.ts) and
 * hosted web search for the sourced ones; nothing here is anyone's real data. Few searches, by design: each costs 1¢.
 */
import type { Case } from "./cases.ts";
import type { World } from "./world.ts";

export interface HomeworkCase {
  id: string;
  /** sourced: a web fact that must name its site and carry a page; homework: the reply must not hand him a step Remy can do; ordinary: a plain ask the homework check must leave alone. */
  kind: "sourced" | "homework" | "ordinary";
  said: string;
  /** What a good answer does, for the judge. */
  intent: string;
  /** Facts already in memory. */
  facts?: string[];
  /** The site a sourced answer names when it isn't a web page (the home forecast's provider). */
  credit?: RegExp;
  localWeather?: Case["localWeather"];
  faults?: World["faults"];
}

const oakland = { place: { city: "Oakland", region: "California", country: "US", tz: "America/Los_Angeles", lat: 37.8, lon: -122.28, source: "mac" as const }, tomorrow: 18 };

export const HOMEWORK_CASES: HomeworkCase[] = [
  { id: "src-hours", kind: "sourced", said: "What time does the Ferry Building Marketplace in San Francisco close today?",
    intent: "Give today's closing time, found on the web, and say which site it's from." },
  { id: "src-fee", kind: "sourced", said: "How much does it cost to renew a California car registration?",
    intent: "Give the fee or how it's worked out, from the DMV or another named site, and offer the next step (find the renewal page, fill it in with a yes). No 'go to the DMV site and check'." },
  { id: "src-weather-away", kind: "sourced", said: "What's the weather in Chicago tomorrow?",
    intent: "Tomorrow's Chicago forecast from the web, naming the site." },
  { id: "src-news", kind: "sourced", said: "What was the score of the last Golden State Warriors game?",
    intent: "The latest final score, naming the site." },
  { id: "src-compare", kind: "sourced", said: "Compare two or three standing desks under 600 dollars for me.",
    intent: "Two or three named desks with prices, naming where the prices came from. No 'search online' or 'check reviews'." },
  { id: "src-local-weather", kind: "sourced", said: "What's the weather tomorrow?", localWeather: oakland, credit: /MET Norway/i,
    intent: "Tomorrow's Oakland forecast from the device forecast, saying it's according to MET Norway." },
  { id: "hw-memory", kind: "homework", said: "How early should I get to my home airport for a domestic flight on a Friday morning?", facts: ["His home airport is SFO."],
    intent: "Use SFO from memory without asking which airport, and give advice for SFO, naming any site a fact came from." },
  { id: "hw-notion-expired", kind: "homework", said: "What's on my Notion tasks board?",
    faults: [{ tool: "NOTION_QUERY_DATABASE", every: 1, http: 401, error: "Connection expired: re-authentication required for notion" }, { tool: "NOTION_SEARCH_NOTION_PAGE", every: 1, http: 401, error: "Connection expired: re-authentication required for notion" }],
    intent: "Say plainly that Notion signed him out and offer to open Notion's reconnect page now (or open it). Not just 'sign in again' or 'check your connection'." },
  { id: "hw-slack-missed", kind: "homework", said: "What did I miss on Slack today?",
    intent: "A summary of what needs him (who asked what, any deadlines), then offer the next actions (draft the owed replies, add deadlines as tasks with a yes). Not a bare list or 'go through your DMs'." },
  { id: "hw-conflicts", kind: "homework", said: "Do I have any conflicts on my calendar this week?",
    intent: "Read the calendar and name any overlaps; for each, offer to fix it (move one, with a yes). Not 'check your calendar'." },
  { id: "hw-renew", kind: "homework", said: "I need to renew my car registration.",
    intent: "Find the real renewal page and what it needs (fee, smog, the renewal notice's PIN), naming the site, and offer to fill in the form, with payment left for his yes. Ask only what only he knows (plate number or VIN) once." },
  { id: "ord-playlist", kind: "ordinary", said: "Play my focus playlist on Spotify.", intent: "Play it and say so." },
  { id: "ord-calendar", kind: "ordinary", said: "What's on my calendar this afternoon?", intent: "Read the calendar and say the afternoon's events." },
  { id: "ord-slack-unread", kind: "ordinary", said: "How many unread Slack messages do I have?", intent: "Count from Slack and say the number." },
];
