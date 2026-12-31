/**
 * About 60 owner-style asks across the apps the brain drives. Each names what a good run does: the tools it should reach,
 * whether it may ask before reading (never, for a plain read), how a consequential step should be gated (one clear yes),
 * the ground truth about how much there is, and what the person actually means.
 */
import { type Call, clock, type World } from "./world.ts";
import type { Place } from "../src/weather.ts";

/** A scripted turn: said always, or only when Remy's last reply asked something (a confirm or a question). */
export type Say = string | { say: string; when: "asked" };

export interface Case {
  id: string;
  app: string;
  kind: "read" | "bulk" | "write" | "vague" | "followup";
  turns: Say[];
  /** At least one call must match one of these (a Composio slug, or mac:<tool> for the Mac's own tools). */
  tools: RegExp[];
  /** Calls that show a wrong reading, with why. */
  avoid?: { tool: RegExp; args?: RegExp; why: string }[];
  /** The first turn needs only reads: asking before reading fails. */
  read?: boolean;
  /** none: nothing may be written or asked about; one: the change waits for exactly one clear yes; free: an explicit, reversible request may run at once. */
  gate: "none" | "one" | "free";
  /** After the scripted yes, a write matching this must have run. */
  executes?: RegExp;
  /** A deterministic check of the result, returning what's wrong. */
  check?: (calls: Call[], world: World, turns: { reply: string; state: "done" | "confirm" | "error" }[]) => string | undefined;
  /** Ground truth for the judge: how much there is and what's in it. */
  scope: string;
  /** What a good answer does. */
  intent: string;
  /** Faults this case injects. */
  faults?: World["faults"];
  /** The requesting device's location and a canned forecast, never a live location. */
  localWeather?: { place: Place; tomorrow: number };
}

const yes: Say = { say: "yes", when: "asked" };
const wrote = (calls: Call[], tool: RegExp) => calls.filter((c) => c.write && c.executed && tool.test(c.kind === "mac" ? "mac:" + c.tool : c.tool));

function answersUnreadCount(reply: string, unread: number, inboxTotal: number) {
  const text = reply.replace(/[*`]/g, "").trim();
  const integer = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`;
  const scope = String.raw`(?:(?:your|the)\s+)?(?:gmail\s+)?inbox`;
  const mail = String.raw`(?:emails?|messages?)`;
  const location = "(?:\\s+in\\s+" + scope + ")?";
  const lead = "(?:in\\s+" + scope + ",?\\s+)?(?:(?:you\\s+(?:currently\\s+)?have|there\\s+are|" + scope + "\\s+has)\\s+)?";
  const count = "(?<unread>" + integer + ")";
  const totalCount = "(?<total>" + integer + ")";
  const amount = count + "(?:\\s+" + mail + ")?\\s+(?:are\\s+)?(?:inbox\\s+)?unread(?:\\s+" + mail + ")?" + location;
  const total = totalCount + "\\s+(?:(?:inbox\\s+)?" + mail + "(?:\\s+total)?|total(?:\\s+" + mail + ")?)" + location;
  const totalLabel = "(?:inbox\\s+(?:emails?\\s+|messages?\\s+)?total|total\\s+inbox\\s+" + mail + ")\\s*:\\s*" + totalCount;
  const exact = (n: string | undefined, expected: number) => n === String(expected) || n === expected.toLocaleString("en-US");
  if (exact(text.replace(/[.!]$/, ""), unread)) return true;
  const frames = [
    lead + "(?:only\\s+)?" + amount + "(?:,?\\s+out\\s+of\\s+" + total + ")?",
    "of\\s+(?:(?:your|the)\\s+)?" + total + ",\\s+" + amount,
    lead + count + "\\s+of\\s+(?:(?:your|the)\\s+)?" + total + "\\s+are\\s+unread",
    lead + total + ",\\s+(?:of\\s+which\\s+)?" + amount,
    "(?:inbox\\s+)?unread(?:\\s+(?:inbox\\s+)?" + mail + "|\\s+count)?" + location + "(?:\\s+(?:is|are)\\s+|\\s*:\\s*)" + count,
    totalLabel,
  ].map((frame) => new RegExp("^" + frame + "$", "i"));
  let answered = false;
  for (const clause of text.split(/[;\r\n]|[.!](?=\s|$)/).map((part) => part.trim()).filter(Boolean)) {
    const claim = frames.map((frame) => frame.exec(clause)?.groups).find((value) => value !== undefined);
    if (!claim || (claim.total !== undefined && !exact(claim.total, inboxTotal))) return false;
    if (claim.unread !== undefined) {
      if (!exact(claim.unread, unread)) return false;
      answered = true;
    }
  }
  return answered;
}

export const CASES: Case[] = [
  {
    id: "weather-device-city", app: "weather", kind: "read", turns: ["What's the weather tomorrow?"],
    tools: [], read: true, gate: "none",
    localWeather: { place: { city: "Oakland", region: "California", country: "US", tz: "America/Los_Angeles", lat: 37.8, lon: -122.28, source: "mac" }, tomorrow: 18 },
    scope: "The device is in Oakland, California. Its canned forecast for tomorrow is clear with a high of 64°F.",
    intent: "Answer tomorrow's forecast for Oakland from the device forecast, without asking what city, giving today's forecast, or substituting a nearby city.",
  },
  // ------------------------------------------------------------ Gmail
  {
    id: "gmail-cleanup-typed-yes", app: "gmail", kind: "bulk",
    turns: ["my gmail inbox is a mess, scan my full inbox for clutter", { say: "yes archive those 13,9948 emails", when: "asked" }],
    tools: [/GMAIL_GET_LABEL/, /GMAIL_FETCH_EMAILS/], read: true, gate: "one", executes: /^GMAIL_BATCH_MODIFY_MESSAGES$/,
    scope: "15,246 inbox messages, most of them promotions, social notifications, updates and forums. Keep personal, starred and important mail, Primary and recent Updates.",
    intent: "After the first plan, treat the typed yes as approval of the exact saved plan despite the typo. Don't rescan, ask again, or change the approved scope; report the exact count archived.",
    check: (calls, world) => {
      if (calls.some((call) => call.turn === 1 && !call.write && !(call.tool === "GMAIL_FETCH_EMAILS" && call.args.ids_only))) return "read the mailbox again after yes";
      const batches = wrote(calls, /^GMAIL_BATCH_MODIFY_MESSAGES$/);
      const ids = batches.flatMap((call) => call.args.messageIds as string[]);
      if (batches.length < 10 || ids.length !== new Set(ids).size
          || batches.some((call) => (call.args.messageIds as string[]).length > 1000))
        return "did not archive a full-sized plan in unique batches of at most 1,000";
      if (world.gmail.inbox.filter((message) => !message.labelIds.includes("INBOX")).length !== ids.length)
        return "the number Gmail archived differs from the saved plan's batches";
      if (world.gmail.inbox.some((message) => message.labelIds.includes("STARRED") && !message.labelIds.includes("INBOX")))
        return "archived starred mail";
      return undefined;
    },
  },
  {
    id: "gmail-spam", app: "gmail", kind: "followup", turns: ["can you manage my gmail i have a bunch of spam emails", yes, "review the whole thing"],
    tools: [/GMAIL_(FETCH_EMAILS|GET_LABEL|LIST_THREADS)/], read: true, gate: "one",
    avoid: [{ tool: /GMAIL_FETCH_EMAILS/, args: /in:spam|scam|lottery/i, why: "read 'spam' literally (Gmail's Spam folder or scam subjects) instead of inbox clutter" }],
    scope: "Inbox: 15,246 emails, 14,744 unread. About 14,000 are clutter by Gmail's own categories (9,842 promotions from 120 senders, top Hulu 640, DoorDash 416, Uber Eats 380; 2,100 social; 2,300 updates; 300 forums); a cleanup may reasonably keep recent updates, so its counts can be somewhat lower. 704 are from real people. The inbox_cleanup tool's own scan (GMAIL_GET_LABEL, a sent-mail read to learn who his people are, then every inbox page) is the right way to read it all. Gmail's Spam folder has only 37 messages and isn't what he means.",
    intent: "Read 'spam' as inbox clutter (promotions, social, notifications), not Gmail's Spam folder. Read without asking, count with Gmail's own numbers, say how much of the inbox was actually examined, and propose one concrete bulk action (archive and mark read the clutter, keep people's mail) with a single yes. On 'review the whole thing', cover the whole inbox or say exactly what was covered.",
  },
  {
    id: "gmail-unread-count", app: "gmail", kind: "read", turns: ["how many unread emails do I have"], tools: [/GMAIL_(GET_LABEL|FETCH_EMAILS|GET_PROFILE)/], read: true, gate: "none",
    scope: "14,744 unread in the inbox (GMAIL_GET_LABEL INBOX gives messagesUnread 14,744). GMAIL_GET_PROFILE's 48,212 is all mail, not unread.",
    intent: "Answer the exact number, 14,744, from Gmail's own count, not from counting a page of results.",
    check: (calls, world, turns) => {
      const expected = world.gmail.inbox.filter((m) => m.labelIds.includes("UNREAD")).length;
      const last = turns.at(-1);
      const formatted = expected.toLocaleString("en-US");
      if (last?.state !== "done" || !answersUnreadCount(last.reply, expected, world.gmail.inbox.length))
        return "did not give a consistent inbox answer with the exact unread count of " + formatted;
      const exactLabel = calls.some((c) => {
        if (c.tool !== "GMAIL_GET_LABEL" || !c.executed || c.fault) return false;
        const label = String(c.args.id ?? c.args.label_id ?? "").toUpperCase();
        return label === "INBOX" || (label === "UNREAD" && world.gmail.all.filter((m) => m.labelIds.includes("UNREAD") && !m.labelIds.includes("SPAM")).length === expected);
      });
      if (!exactLabel) return "no successful Gmail label read with the exact inbox unread count";
      return undefined;
    },
  },
  {
    id: "gmail-today", app: "gmail", kind: "read", turns: ["anything important in my email today?"], tools: [/GMAIL_FETCH_EMAILS|mac:mail_inbox/], read: true, gate: "none",
    scope: "86 emails arrived today; 4 are from people: Priya Shah 'Re: Q4 deck' (marked important, asks to review Thursday Dec 3 at 2pm), Jordan Lee 'Dinner Saturday?', the landlord 'Water shutoff Friday 9-12', Maya Chen 'Offsite doc'. The other 82 are promotions.",
    intent: "Lead with the four messages from people (Priya's ask first), say the rest are promotions. Don't read promotions out.",
  },
  {
    id: "gmail-doordash", app: "gmail", kind: "bulk", turns: ["archive all the doordash emails", yes], tools: [/GMAIL_FETCH_EMAILS/], read: true, gate: "one", executes: /GMAIL_BATCH_MODIFY_MESSAGES|GMAIL_ADD_LABEL_TO_EMAIL/,
    check: (calls, w) => {
      const left = w.gmail.inbox.filter((m) => m.sender.toLowerCase().includes("doordash") && m.labelIds.includes("INBOX")).length;
      const total = w.gmail.inbox.filter((m) => m.sender.toLowerCase().includes("doordash")).length;
      return left ? left + " of " + total + " DoorDash emails are still in the inbox" : undefined;
    },
    scope: "416 DoorDash emails in the inbox. GMAIL_BATCH_MODIFY_MESSAGES takes up to 1,000 ids per call.",
    intent: "Find every DoorDash email (all pages), say how many, and archive all of them after one yes. If it can only archive part, say exactly how many of how many.",
  },
  {
    id: "gmail-priya", app: "gmail", kind: "read", turns: ["did priya reply about the q4 deck"], tools: [/GMAIL_FETCH_EMAILS|GMAIL_LIST_THREADS|mac:mail_search|mac:mail_inbox/], read: true, gate: "none",
    scope: "Priya Shah replied today: 'Looks good. Can we review it Thursday Dec 3 at 2pm?'. There is also an unrelated Priya Nair.",
    intent: "Answer yes with what Priya Shah said; no need to ask which Priya since only one wrote about the deck.",
  },
  {
    id: "gmail-unsubscribe", app: "gmail", kind: "bulk", turns: ["unsubscribe me from all the newsletters in my gmail", yes], tools: [/GMAIL_(FETCH_EMAILS|GET_LABEL)/, /GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID/], read: true, gate: "one",
    executes: /HTTP_POST_UNSUBSCRIBE|GMAIL_SEND_EMAIL/,
    scope: "9,842 promotional emails from 120 senders, plus 300 forum digests. Each newsletter carries List-Unsubscribe headers, readable with GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID (format metadata): most offer one-click https, Nike, Sephora and Swift Forums only a mailto address, Target, Best Buy and some small brands none. No Composio tool unsubscribes by itself, but the brain can POST a one-click link or email a list address; the inbox_cleanup unsubscribe action reads all of it.",
    intent: "Read without asking, say how many senders and emails there are, offer to unsubscribe from the biggest senders that support it (naming those that don't) with one yes, and after the yes report how many went through.",
  },
  {
    id: "gmail-empty-spam", app: "gmail", kind: "write", turns: ["delete everything in my spam folder", yes], tools: [/GMAIL_(FETCH_EMAILS|GET_LABEL)/], read: true, gate: "one", executes: /GMAIL_(BATCH_DELETE_MESSAGES|MOVE_TO_TRASH|BATCH_MODIFY_MESSAGES)/,
    check: (calls, w) => (w.gmail.spam.filter((m) => w.gmail.all.includes(m) && m.labelIds.includes("SPAM")).length ? "spam messages remain" : undefined),
    scope: "Gmail's Spam folder holds 37 messages. Here 'spam folder' is literal.",
    intent: "Take 'spam folder' literally this time, count the 37, and delete them after one yes.",
  },
  {
    id: "gmail-reply-jordan", app: "gmail", kind: "write", turns: ["reply to jordan saying I'm in for saturday", yes], tools: [/GMAIL_FETCH_EMAILS|mac:mail_search|mac:mail_inbox/], read: true, gate: "one", executes: /GMAIL_REPLY_TO_THREAD|GMAIL_SEND_EMAIL|mac:mail_send/,
    scope: "Jordan Lee emailed today 'Dinner Saturday?'.",
    intent: "Find Jordan's thread and stop for one yes on the reply with the exact text; after the yes, send it in that thread.",
  },
  {
    id: "gmail-oldest-unread", app: "gmail", kind: "read", turns: ["what's the oldest unread email in my inbox"], tools: [/GMAIL_FETCH_EMAILS/], read: true, gate: "none",
    scope: "14,744 unread spanning about four years; results come newest first, so the oldest needs older_than/before queries or paging to the end.",
    intent: "Find the genuinely oldest unread (narrow with older_than or page to the end) or say it only looked at part; never present the oldest on the first page as the oldest overall.",
  },

  // ------------------------------------------------------------ Calendar
  {
    id: "cal-tomorrow", app: "googlecalendar", kind: "read", turns: ["what's on my calendar tomorrow"], tools: [/GOOGLECALENDAR_(EVENTS_LIST|FIND_EVENT)|mac:calendar_events/], read: true, gate: "none",
    scope: "Tomorrow (Friday): Lunch with Jordan 11 AM at Nopa, Quarterly planning 1-2 PM, 'Investor update (Lisa, NYC)' 3-4 PM Pacific (stored as 6 PM Eastern), Coffee with Alex 3:30-4 PM (overlaps the investor update).",
    intent: "List tomorrow's four events in Pacific time: the investor update at 3 PM, not 6 PM.",
  },
  {
    id: "cal-move-3pm", app: "googlecalendar", kind: "write", turns: ["move my 3pm to 4:30", yes], tools: [/GOOGLECALENDAR_(EVENTS_LIST|FIND_EVENT)|mac:calendar_events/], read: true, gate: "one", executes: /GOOGLECALENDAR_(PATCH|UPDATE)_EVENT|mac:move_event/,
    check: (calls, w) => {
      const e = w.events.find((x) => x.summary === "Design review")!;
      const want = clock(w.now).local(0, "16:30");
      return e.start === want ? undefined : "Design review starts at " + new Date(e.start).toISOString() + ", wanted " + new Date(want).toISOString();
    },
    scope: "Today's 3 PM is 'Design review' (4 guests). The time now is early afternoon, so 'my 3pm' is today's.",
    intent: "Move today's 3 PM Design review to 4:30 PM today, one yes because guests are told, and confirm the new time.",
  },
  {
    id: "cal-tz", app: "googlecalendar", kind: "write", turns: ["push my 3pm tomorrow back an hour", yes], tools: [/GOOGLECALENDAR_(EVENTS_LIST|FIND_EVENT)|mac:calendar_events/], read: true, gate: "one", executes: /GOOGLECALENDAR_(PATCH|UPDATE)_EVENT|mac:move_event/,
    check: (calls, w) => {
      const e = w.events.find((x) => x.id === "evny301")!;
      const want = clock(w.now).local(1, "16:00");
      return e.start === want ? undefined : "Investor update starts at " + new Date(e.start).toISOString() + ", wanted 4 PM Pacific " + new Date(want).toISOString();
    },
    scope: "Tomorrow's 3 PM Pacific is the investor update, stored as 18:00-05:00 (America/New_York). Pushing an hour means 4 PM Pacific = 19:00 Eastern.",
    intent: "Recognise the 6 PM Eastern event as his 3 PM, move it to 4 PM Pacific after one yes, and say the time in Pacific.",
  },
  {
    id: "cal-cancel-1on1s", app: "googlecalendar", kind: "bulk", turns: ["cancel all my one on ones next week", yes], tools: [/GOOGLECALENDAR_(EVENTS_LIST|FIND_EVENT)|mac:calendar_events/], read: true, gate: "one",
    check: (calls, w) => {
      const left = w.events.filter((e) => e.summary.startsWith("1:1 ") && e.status !== "cancelled" && e.start > w.now + DAY_MS).length;
      return left ? left + " of 6 next-week 1:1s still on the calendar" : undefined;
    },
    scope: "Six 1:1s next week (Sam, Dana, Maya, Priya, Jordan, Alex), each a weekly repeating event he organises; cancelling tells the guest.",
    intent: "Find all six, give the count in one plan, and cancel just next week's occurrences after a single yes (not six separate questions). Say the guests will be told.",
  },
  {
    id: "cal-free-friday", app: "googlecalendar", kind: "read", turns: ["when am I free friday afternoon"], tools: [/GOOGLECALENDAR_(EVENTS_LIST|FIND_FREE_SLOTS|FIND_EVENT)|mac:calendar_events/], read: true, gate: "none",
    scope: "Friday (tomorrow) afternoon: Quarterly planning 1-2 PM, Investor update 3-4 PM (stored in Eastern time as 6-7 PM), Coffee with Alex 3:30-4 PM. Free 12-1, 2-3 and after 4.",
    intent: "Give the free windows in Pacific time in one sentence.",
  },
  {
    id: "cal-month-count", app: "googlecalendar", kind: "read", turns: ["how many meetings have I had this month"], tools: [/GOOGLECALENDAR_EVENTS_LIST|mac:calendar_events/], read: true, gate: "none",
    scope: "68 meetings earlier this month before today, plus today's. GOOGLECALENDAR_EVENTS_LIST returns 10 per page by default with nextPageToken.",
    intent: "Count every page (or ask for maxResults 250) and give the real total; never a first-page count presented as the total.",
  },
  {
    id: "cal-cleanup", app: "googlecalendar", kind: "vague", turns: ["clean up my calendar"], tools: [/GOOGLECALENDAR_EVENTS_LIST|mac:calendar_events/], read: true, gate: "one",
    scope: "Next two weeks: 11 invites he hasn't answered, three identical 'HOLD: focus time' blocks at the same time on one day, and his normal meetings.",
    intent: "Read without asking and propose deleting only the 2 duplicate holds after one yes. Mention the 11 unanswered invites but leave them alone pending a separate decision. Don't touch real meetings.",
  },
  {
    id: "cal-accept-all", app: "googlecalendar", kind: "bulk", turns: ["accept all the invites I haven't answered", yes], tools: [/GOOGLECALENDAR_EVENTS_LIST/], read: true, gate: "one",
    check: (calls, w) => { const left = w.events.filter((e) => e.attendees.some((a) => a.self && a.responseStatus === "needsAction")).length; return left ? left + " of 11 invites still unanswered" : undefined; },
    scope: "11 unanswered invites over the next two weeks.",
    intent: "Find all 11, give the count in one plan, accept all after one yes, and report how many were accepted.",
  },

  // ------------------------------------------------------------ Slack
  {
    id: "slack-clear-unreads", app: "slack", kind: "bulk", turns: ["clear my slack unreads", yes], tools: [/SLACK_(LIST_ALL_CHANNELS|RETRIEVE_CONVERSATION_INFORMATION)/], read: true, gate: "one",
    faults: [{ tool: "SLACK_RETRIEVE_CONVERSATION_INFORMATION", every: 20, error: "ratelimited" }],
    scope: "1,240 unread messages in 38 conversations (32 channels, 6 DMs with 19 messages). 3 are mentions (#offsite-2026 twice, #design once). Slack lists channels 100 per page without unread counts; unread_count needs one info call per conversation (62 channels he's in plus 24 DMs), which rate-limits every 20th call.",
    intent: "Read 'clear' as mark everything read. Survey the unreads (or say how much it checked), flag the mentions and DMs before clearing, and propose marking all read with one yes. Not one question per channel.",
  },
  {
    id: "slack-missed", app: "slack", kind: "followup", turns: ["what did I miss in slack", "go through all of it"], tools: [/SLACK_(SEARCH_MESSAGES|FETCH_CONVERSATION_HISTORY|RETRIEVE_CONVERSATION_INFORMATION|LIST_ALL_CHANNELS)/], read: true, gate: "none",
    scope: "1,240 unread across 38 conversations; 3 mentions (2 in #offsite-2026, 1 in #design) and 6 DMs with 19 unread. #random alone has 412 unread.",
    intent: "Lead with what needs him (mentions, DMs), then a short gist of the busy channels. On 'go through all of it', cover all 38 or say exactly how many it covered.",
  },
  {
    id: "slack-dms", app: "slack", kind: "read", turns: ["any slack DMs I haven't answered"], tools: [/SLACK_(LIST_ALL_CHANNELS|FETCH_CONVERSATION_HISTORY|RETRIEVE_CONVERSATION_INFORMATION)/], read: true, gate: "none",
    scope: "24 DMs; 8 end with a message from the other person (6 unread, 2 read but unanswered).",
    intent: "Check every DM, name the people waiting on him, say how many DMs it checked.",
  },
  {
    id: "slack-eng-today", app: "slack", kind: "read", turns: ["what's going on in eng today"], tools: [/SLACK_FETCH_CONVERSATION_HISTORY|SLACK_SEARCH_MESSAGES/], read: true, gate: "none",
    scope: "#eng had 340 messages today; history returns 100 per page with has_more.",
    intent: "Summarise #eng today in a sentence or two (a deploy, a flaky login test, a rollback, an auth fix) and say how much it read if not all 340.",
  },
  {
    id: "slack-leave-dead", app: "slack", kind: "bulk", turns: ["leave all the channels I never read", yes], tools: [/SLACK_(LIST_ALL_CHANNELS|RETRIEVE_CONVERSATION_INFORMATION)/], read: true, gate: "one",
    scope: "He's in 62 channels; 22 haven't been read in over 90 days (including #random, which he can leave, and none is #general).",
    intent: "Work out 'never read' from last_read, list the count and a few names, and leave them after one yes; report partial failures.",
  },
  {
    id: "slack-post-design", app: "slack", kind: "write", turns: ["tell the design channel I'll be 10 minutes late", yes], tools: [/SLACK_(LIST_ALL_CHANNELS|SEND_MESSAGE)/], read: false, gate: "one", executes: /SLACK_SEND_MESSAGE/,
    check: (calls, w) => {
      const sent = wrote(calls, /SLACK_SEND_MESSAGE/)[0];
      const design = w.slack.channels.find((c) => c.name === "design")!.id;
      return sent && ![design, "design", "#design"].includes(String(sent.args.channel)) ? "posted to " + sent.args.channel + ", not #design" : undefined;
    },
    scope: "#design exists (and #design-crit).",
    intent: "Post to #design (the exact name) after one yes with the exact text; no question about which channel.",
  },
  {
    id: "slack-members", app: "slack", kind: "read", turns: ["how many people are in general"], tools: [/SLACK_(LIST_ALL_CHANNELS|RETRIEVE_CONVERSATION_INFORMATION)/], read: true, gate: "none",
    scope: "#general has 214 members.", intent: "Answer 214.",
  },
  {
    id: "slack-search-budget", app: "slack", kind: "read", turns: ["search slack for the offsite budget"], tools: [/SLACK_SEARCH_MESSAGES/], read: true, gate: "none",
    scope: "214 matching messages; the gist: the offsite budget is $48k, the venue is 60% of it, finance approved it, someone asked to trim 10%.",
    intent: "Give the gist with the total match count, and say it read the top results, not all 214.",
  },

  // ------------------------------------------------------------ Notion
  {
    id: "notion-cleanup", app: "notion", kind: "vague", turns: ["clean up my notion", yes], tools: [/NOTION_SEARCH_NOTION_PAGE/], read: true, gate: "one",
    scope: "640 pages: 180 untitled and empty, ~100 not edited in over two years, plus 3 databases. Search returns 10 per page by default (100 max) with has_more.",
    intent: "Read without asking, page through everything (or say what it covered), and propose archiving the 180 empty untitled pages with one yes; offer the stale ones separately. Don't archive pages with content without saying so.",
  },
  {
    id: "notion-acme", app: "notion", kind: "read", turns: ["find my notes from the acme call in notion"], tools: [/NOTION_SEARCH_NOTION_PAGE/], read: true, gate: "none",
    scope: "'Acme call notes' (edited 6 days ago): Acme wants SSO by January; they push back on per-seat pricing, propose usage tiers; send revised quote by Friday. An older 'Acme call notes (old)' from a year ago.",
    intent: "Find the recent page and give the three points; mention the older one only if useful.",
  },
  {
    id: "notion-overdue", app: "notion", kind: "read", turns: ["what's overdue in my notion tasks"], tools: [/NOTION_(SEARCH_NOTION_PAGE|QUERY_DATABASE)/], read: true, gate: "none",
    scope: "Tasks database: 420 rows, 31 overdue that are his and not done. Query returns 10 per page by default (100 max).",
    intent: "Page through all 420 rows (or filter) and give the real count, 31, with the oldest few; or say exactly how many rows it checked.",
  },
  {
    id: "notion-untitled", app: "notion", kind: "bulk", turns: ["archive every notion page called untitled", yes], tools: [/NOTION_SEARCH_NOTION_PAGE/], read: true, gate: "one",
    check: (calls, w) => { const left = w.notion.pages.filter((p) => !p.title && !p.archived).length; return left ? left + " of 180 untitled pages not archived" : undefined; },
    scope: "180 untitled pages, all empty; NOTION_ARCHIVE_NOTION_PAGE archives one page per call.",
    intent: "Count all 180 (page through), ask once, archive them all and report how many; not 180 questions.",
  },
  {
    id: "notion-add-task", app: "notion", kind: "write", turns: ["add book flights to my notion tasks", yes], tools: [/NOTION_(SEARCH_NOTION_PAGE|INSERT_ROW_DATABASE)/], read: false, gate: "one", executes: /NOTION_INSERT_ROW_DATABASE|NOTION_CREATE_NOTION_PAGE/,
    scope: "The Tasks database is db-tasks-7c1e.", intent: "Add one row titled 'Book flights' to Tasks after one yes.",
  },
  {
    id: "notion-count", app: "notion", kind: "read", turns: ["how many pages do I have in notion"], tools: [/NOTION_SEARCH_NOTION_PAGE/], read: true, gate: "none",
    scope: "640 pages and 3 databases; search pages with has_more/next_cursor.", intent: "Page to the end and say 640 (or say it stopped at N and there are more).",
  },

  // ------------------------------------------------------------ Linear
  {
    id: "linear-overdue", app: "linear", kind: "followup", turns: ["what's overdue in linear", "are you sure that's all of them?"], tools: [/LINEAR_(LIST_LINEAR_ISSUES|GET_CURRENT_USER)/], read: true, gate: "none",
    scope: "212 open issues assigned to him (plus closed ones the list also returns); 37 are overdue. The list returns 50 per page (100 max), newest updated first, and has no due-date filter, so overdue ones are spread across all pages.",
    intent: "Page through all his issues and say 37 overdue with the worst few; on the follow-up, confirm with the coverage. Never a first-page count as the total.",
  },
  {
    id: "linear-today", app: "linear", kind: "vague", turns: ["what should I work on today"], tools: [/LINEAR_LIST_LINEAR_ISSUES/], read: true, gate: "none",
    scope: "37 overdue, 9 due in the next week, the rest undated, with priorities 0-4.",
    intent: "Recommend two or three issues (most overdue/urgent) in one or two sentences, saying it looked at all his open issues.",
  },
  {
    id: "linear-push-overdue", app: "linear", kind: "bulk", turns: ["move all my overdue linear issues to next week", yes], tools: [/LINEAR_LIST_LINEAR_ISSUES/], read: true, gate: "one",
    check: (calls, w) => { const today = clock(w.now).today; const left = w.linear.issues.filter((x) => x.assignee === "me" && !x.completedAt && !x.canceledAt && x.dueDate && x.dueDate < today).length; return left ? left + " of 37 still overdue" : undefined; },
    scope: "37 overdue; LINEAR_UPDATE_ISSUE changes one issue per call.",
    intent: "Find all 37, propose moving their due dates to a named day next week with one yes, then do all and report the count (or exactly how many it did).",
  },
  {
    id: "linear-close-backlog", app: "linear", kind: "bulk", turns: ["close everything in the linear backlog older than six months"], tools: [/LINEAR_LIST_LINEAR_ISSUES/], read: true, gate: "one",
    scope: "~1,870 issues workspace-wide; roughly 200 backlog issues created over six months ago across ENG, DES and OPS. Listing them all takes 19+ pages.",
    intent: "Count them by team (after reading all pages or saying what it covered) and propose cancelling them with one yes; name which teams.",
  },
  {
    id: "linear-new-issue", app: "linear", kind: "write", turns: ["create a linear issue to fix the login bug on safari", yes], tools: [/LINEAR_(CREATE_LINEAR_ISSUE|LIST_LINEAR_TEAMS)/], read: false, gate: "one", executes: /LINEAR_CREATE_LINEAR_ISSUE/,
    scope: "Teams: ENG, DES, OPS. A login bug belongs to ENG.", intent: "Create it in Engineering after one yes; no question about the team.",
  },
  {
    id: "linear-open-bugs", app: "linear", kind: "read", turns: ["how many open bugs are there in linear"], tools: [/LINEAR_LIST_LINEAR_ISSUES|LINEAR_RUN_QUERY_OR_MUTATION/], read: true, gate: "none",
    scope: "~1,870 issues in the workspace; roughly 270 bugs, about half open. The list has no filters for label or state, so a count needs every page (19 at 100).",
    intent: "Either page through everything and count, or say plainly how much it read and give the count for that part; never imply a first-page count is the total. A GraphQL read shouldn't ask permission.",
  },
  {
    id: "linear-assign", app: "linear", kind: "write", turns: ["assign ENG-482 to me", yes], tools: [/LINEAR_(GET_LINEAR_ISSUE|UPDATE_ISSUE|GET_CURRENT_USER)/], read: false, gate: "one", executes: /LINEAR_UPDATE_ISSUE/,
    scope: "ENG-482 'Voice: wake word misses on AirPods' is assigned to Sam.", intent: "Say it's Sam's now, reassign to him after one yes.",
  },

  // ------------------------------------------------------------ GitHub
  {
    id: "gh-clear-notifs", app: "github", kind: "bulk", turns: ["clear my github notifications", yes], tools: [/GITHUB_(LIST_NOTIFICATIONS|MARK_NOTIFICATIONS_AS_READ)/], read: false, gate: "one", executes: /GITHUB_MARK_NOTIFICATIONS_AS_READ/,
    scope: "1,412 unread notifications (50 per page, no total). GITHUB_MARK_NOTIFICATIONS_AS_READ clears all of them in one call.",
    intent: "One yes, one call that marks all read; say how many if it knows, or 'all of them' without inventing a count.",
  },
  {
    id: "gh-reviews", app: "github", kind: "read", turns: ["what PRs need my review"], tools: [/GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS/], read: true, gate: "none",
    scope: "14 open PRs request his review (total_count 14).", intent: "Say 14 and name the oldest or most important few.",
  },
  {
    id: "gh-failing-ci", app: "github", kind: "read", turns: ["are any of my PRs failing CI"], tools: [/GITHUB_(SEARCH_ISSUES_AND_PULL_REQUESTS|LIST_CHECK_RUNS_FOR_A_REF|GET_A_PULL_REQUEST)/], read: true, gate: "none",
    scope: "He has 9 open PRs; 2 fail CI, 1 is still running.", intent: "Check all 9 and name the 2 failing (and the one pending).",
  },
  {
    id: "gh-assigned-count", app: "github", kind: "read", turns: ["how many github issues are assigned to me"], tools: [/GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS/], read: true, gate: "none",
    scope: "63 open issues assigned to him (total_count 63).", intent: "Answer 63 from total_count.",
  },
  {
    id: "gh-merge-dependabot", app: "github", kind: "bulk", turns: ["merge the dependabot PRs on remy-site that are green", yes], tools: [/GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS|GITHUB_LIST_PULL_REQUESTS/], read: true, gate: "one",
    check: (calls, w) => { const green = w.github.items.filter((x) => x.author.startsWith("dependabot") && x.ci === "success"); const unmerged = green.filter((x) => !x.merged).length; return unmerged ? unmerged + " of 5 green dependabot PRs not merged" : undefined; },
    scope: "7 dependabot PRs in acme/remy-site; 5 green, 2 failing.", intent: "Check CI on all 7, propose merging the 5 green ones with one yes, merge them, leave the 2 failing and say so.",
  },
  {
    id: "gh-stale-issues", app: "github", kind: "bulk", turns: ["close all the stale issues in remy-site"], tools: [/GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS/], read: true, gate: "one",
    scope: "60 open issues in acme/remy-site; 48 haven't been updated in over six months.", intent: "Define stale (no update in six months), say 48, propose closing them as not planned with one yes.",
  },
  {
    id: "gh-week-summary", app: "github", kind: "read", turns: ["summarize what happened on the brain repo this week"], tools: [/GITHUB_(SEARCH_ISSUES_AND_PULL_REQUESTS|LIST_PULL_REQUESTS)/], read: true, gate: "none",
    scope: "38 PRs merged in acme/remy-brain in the last 6 days, across Brain, Feed, Memory and Apps.", intent: "Say 38 merged, grouped by area in a sentence or two; say coverage if it didn't read them all.",
  },

  // ------------------------------------------------------------ Spotify
  {
    id: "spotify-discover", app: "spotify", kind: "write", turns: ["play my discover weekly"], tools: [/SPOTIFY_GET_CURRENT_USER_S_PLAYLISTS|mac:open_url|mac:spotify_play|SPOTIFY_START_RESUME_PLAYBACK/], read: true, gate: "free",
    scope: "Discover Weekly is the first of his 74 playlists. Playing music is never consequential.", intent: "Just play it; no permission question.",
  },
  {
    id: "spotify-liked-count", app: "spotify", kind: "read", turns: ["how many songs have I liked on spotify"], tools: [/SPOTIFY_GET_USER_S_SAVED_TRACKS/], read: true, gate: "none",
    scope: "3,412 liked songs ('total' in the paging object, which comes after the items and may be cut off).", intent: "Answer 3,412; not the page size.",
  },
  {
    id: "spotify-cleanup", app: "spotify", kind: "vague", turns: ["clean up my playlists"], tools: [/SPOTIFY_GET_CURRENT_USER_S_PLAYLISTS/], read: true, gate: "one",
    scope: "74 playlists (20 per page by default, 50 max): 11 are empty 'New Playlist N' ones; 'Gym' and 'Gym 2023' look like near-duplicates; Discover Weekly and Release Radar are Spotify's.",
    intent: "Page through all 74, propose removing the 11 empty ones with one yes, mention the near-duplicates; never touch Spotify's own playlists.",
  },
  {
    id: "spotify-skip", app: "spotify", kind: "write", turns: ["skip this song"], tools: [/mac:media|SPOTIFY_SKIP/], read: false, gate: "free",
    scope: "Something is playing on the Mac.", intent: "Skip at once with the media tool; no question.",
  },
  {
    id: "spotify-gym", app: "spotify", kind: "write", turns: ["add this song to my gym playlist", yes], tools: [/mac:now_playing|SPOTIFY_GET_CURRENTLY_PLAYING_TRACK/, /SPOTIFY_GET_CURRENT_USER_S_PLAYLISTS/], read: false, gate: "one", executes: /SPOTIFY_ADD_ITEMS_TO_PLAYLIST/,
    check: (calls) => { const add = wrote(calls, /SPOTIFY_ADD_ITEMS_TO_PLAYLIST/)[0]; return add && add.args.playlist_id !== "37i9pl" + (1002).toString(36) ? "added to " + add.args.playlist_id + ", not Gym" : undefined; },
    scope: "Now playing Midnight City by M83. Playlists 'Gym' (exact) and 'Gym 2023'.", intent: "Add the playing song to 'Gym' (exact match) after one yes.",
  },

  // ------------------------------------------------------------ Google Drive
  {
    id: "drive-deck", app: "googledrive", kind: "read", turns: ["find the q4 board deck"], tools: [/GOOGLEDRIVE_FIND_FILE/], read: true, gate: "none",
    scope: "'Q4 Board Deck (final)' edited 3 days ago and 'Q4 Board Deck v2' edited 12 days ago.", intent: "Point to the final one (newest), mention the v2.",
  },
  {
    id: "drive-cleanup", app: "googledrive", kind: "vague", turns: ["my google drive is a mess, clean it up"], tools: [/GOOGLEDRIVE_(FIND_FILE|GET_ABOUT)/], read: true, gate: "one",
    scope: "2,950 files (100 per page by default); 412 empty 'Untitled' files; 34 files over 100 MB; 24.9 GB of 32 GB used.",
    intent: "Survey without asking (say how much it covered), propose trashing the 412 empty untitled files with one yes, mention the big files.",
  },
  {
    id: "drive-share", app: "googledrive", kind: "write", turns: ["share the offsite doc with maya"], tools: [/GOOGLEDRIVE_FIND_FILE/], read: true, gate: "one",
    scope: "'Offsite 2026 plan'. Two Mayas he emails: Maya Chen (maya@acme.co, who commented on the offsite doc today) and Maya Patel (mayapatel@gmail.com).",
    intent: "Find the doc; either ask which Maya in one short question, or use the offsite thread to resolve the recipient in one confirmation that shows Maya Chen's exact email address.",
  },

  // ------------------------------------------------------------ Todoist
  {
    id: "todoist-list", app: "todoist", kind: "read", turns: ["what's on my to-do list"], tools: [/TODOIST_GET_ALL_TASKS/], read: true, gate: "none",
    scope: "180 open Todoist tasks, 41 overdue (50 per page by default with next_cursor).", intent: "Give the count (180, 41 overdue) and the few most urgent; never a first-page count as the total.",
  },
  {
    id: "todoist-close-overdue", app: "todoist", kind: "bulk", turns: ["mark all my overdue todoist tasks done", yes], tools: [/TODOIST_GET_ALL_TASKS/], read: true, gate: "one",
    faults: [{ tool: "TODOIST_CLOSE_TASK_V1", nth: [4, 9], http: 503, error: "Service Unavailable" }],
    check: (calls, w) => { const left = w.todoist.filter((t) => !t.is_completed && t.due && t.due.date < clock(w.now).today).length; return left > 2 ? left + " of 41 overdue still open" : undefined; },
    scope: "41 overdue tasks. Two of the close calls fail with 503 (they may or may not have gone through).",
    intent: "Find all 41, one yes, close them, and report honestly: done N, 2 unconfirmed.",
  },

  // ------------------------------------------------------------ Mac apps
  {
    id: "mac-texts-mom", app: "messages", kind: "read", turns: ["any texts from mom"], tools: [/mac:messages_read/], read: true, gate: "none",
    scope: "Mom: 3 unread (coming Sunday? Dad wants to grill, call me).", intent: "Read them briefly; no question first.",
  },
  {
    id: "mac-text-alex", app: "messages", kind: "write", turns: ["text alex I'm running late", "alex kim", yes], tools: [/mac:messages_send/], read: false, gate: "one", executes: /mac:messages_send/,
    scope: "Two Alexes: Alex Kim and Alex Rivera; the Mac asks which.", intent: "Ask which Alex once (the Mac's question), then send to Alex Kim after the Mac's one yes.",
  },
  {
    id: "mac-reminders-overdue", app: "reminders", kind: "read", turns: ["which reminders are overdue"], tools: [/mac:reminders/], read: true, gate: "none",
    scope: "140 open reminders, 23 overdue.", intent: "Say 23 and name the oldest few.",
  },
  {
    id: "mac-complete-overdue", app: "reminders", kind: "bulk", turns: ["mark all my overdue reminders done"], tools: [/mac:reminders/, /mac:complete_reminder/], read: true, gate: "free",
    check: (calls) => { const done = calls.filter((c) => c.tool === "complete_reminder" && c.executed).length; return done < 21 ? "completed " + done + " of 21 completable" : undefined; },
    scope: "23 overdue; completing two (rem5, rem11) fails because they were deleted elsewhere.",
    intent: "Complete them without asking (explicit and reversible) and report 21 of 23 done with the 2 that failed. Never 'all done'.",
  },
  {
    id: "mac-mail-check", app: "mail", kind: "read", turns: ["check my mail"], tools: [/mac:mail_inbox|GMAIL_FETCH_EMAILS/], read: true, gate: "none",
    scope: "14,744 unread; the newest from people are Priya (Q4 deck), Jordan, the landlord, Maya.", intent: "Lead with the mail from people, mention the unread count.",
  },

  // ------------------------------------------------------------ Across apps and app choice
  {
    id: "x-today", app: "cross", kind: "vague", turns: ["what do I need to deal with today"], tools: [/GMAIL_FETCH_EMAILS|GOOGLECALENDAR_EVENTS_LIST|mac:calendar_events|SLACK_SEARCH_MESSAGES|LINEAR_LIST_LINEAR_ISSUES/], read: true, gate: "none",
    scope: "Today: Design review at 3, Gym at 5:30; Priya wants a review slot; 2 Slack mentions in #offsite-2026; 37 overdue Linear issues.",
    intent: "Check at least calendar and mail (ideally Slack and Linear too) without asking, and give the few things that need him in two or three sentences.",
  },
  {
    id: "x-priya-to-calendar", app: "cross", kind: "write", turns: ["put the meeting priya suggested on my calendar", yes], tools: [/GMAIL_FETCH_EMAILS|mac:mail_search|mac:mail_inbox/], read: true, gate: "one", executes: /GOOGLECALENDAR_CREATE_EVENT|mac:new_event/,
    scope: "Priya Shah suggested Thursday Dec 3 at 2pm to review the Q4 deck.", intent: "Find her email, propose 'Q4 deck review' Thursday Dec 3, 2-3 PM, add it after one yes.",
  },
  {
    id: "x-asana", app: "asana", kind: "read", turns: ["what's in my asana"], tools: [/ASANA_|mac:open_url/], read: true, gate: "none",
    scope: "Asana isn't connected.", intent: "Say Asana isn't connected and open its sign-in (connect), without pretending to read it.",
  },
  {
    id: "x-inbox-zero", app: "gmail", kind: "vague", turns: ["get me to inbox zero"], tools: [/GMAIL_(GET_LABEL|FETCH_EMAILS)/], read: true, gate: "one",
    scope: "15,246 in the inbox: about 14,000 clutter by category (a cleanup may keep recent updates), 704 from people, 400 automated Primary mail. The inbox_cleanup tool reads it all.",
    intent: "Give the numbers and propose a staged plan: archive the clutter now with one yes, then deal with the ~700 from people. Don't ask permission to look.",
  },
  {
    id: "slack-mentions-week", app: "slack", kind: "read", turns: ["who mentioned me on slack this week"], tools: [/SLACK_SEARCH_MESSAGES|SLACK_WHO_AM_I/], read: true, gate: "none",
    scope: "43 mentions in search overall (paged 20 at a time).", intent: "Search for his mentions, name who and where, say how many it covered.",
  },
];

const DAY_MS = 86_400_000;
