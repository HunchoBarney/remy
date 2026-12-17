import type { Kept } from "../../src/feed.ts";

/**
 * Every kind of Needs you item as the brain's reads keep it (raw subjects, entities, cut snippets and the message's own
 * words in `body`), realistic and worst case. Synthetic people and mail only. NOW is Thu Dec 10 2026, 2 PM in Los Angeles.
 */
export const NOW = Date.UTC(2026, 11, 10, 22, 0);
export const TZ = "America/Los_Angeles";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The cut the Gmail read makes today: 140 characters, wherever that lands. */
const cut = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 140);

const alex = "Hey Karan,\n\nDoes 3 pm Friday work for you? I can book the big room &amp; order lunch.\n\nThanks!\nAlex";
const dana = "Hi Karan,\nAttached is the renewal for 2026. Rent goes to $3,150/month from February. Please sign by Monday so I can file it with the county.\nBest,\nDana";
const marco = "Hi Karan, invoice #2291 for the kitchen sink repair is attached. Total is $480.00. Could you pay by Dec 15? Venmo or check is fine.\n\nMarco\nRuiz Plumbing";
const priya = "FYI, Q4 numbers are in the board deck now. Slide 14 has the churn breakdown you asked about last week.";
const worst = "Hi all,\r\n\r\nFollowing up on the thread below &mdash; we still don&#39;t have sign-off on the reconciliation for Northwind Industries Holdings&#x27; Q4 board pack (v12). <b>Could you approve the variance on tab 3 by EOD tomorrow</b> so finance can lock the numbers before the audit committee meets? Supercalifragilisticexpialidociousreconciliationnumbersthatneverend.\r\n\r\nOn Tue, Dec 8, 2026 at 9:14 AM Someone wrote:\r\n> earlier text";
const jordan = "Hi Jordan, attaching the redlines from legal. Can you confirm the indemnity change by Friday? Happy to jump on a call.";

export const ITEMS: Kept[] = [
  { id: "gmail:alex", app: "gmail", kind: "reply", from: { name: "Alex Chen", handle: "alex@northwind.example", id: "alex@northwind.example" },
    title: "Re: Fwd: Friday design sync", snippet: cut(alex), body: alex, at: NOW - 3 * HOUR, url: "https://mail.google.com" },
  { id: "gmail:dana", app: "gmail", kind: "reply", from: { name: "Dana Whitfield", handle: "dana@whitfield-properties.example", id: "dana@whitfield-properties.example" },
    title: "Lease renewal for 2026", snippet: cut(dana), body: dana, at: NOW - 26 * HOUR, url: "https://mail.google.com" },
  { id: "gmail:marco", app: "gmail", kind: "reply", from: { name: "Marco Ruiz", handle: "marco@ruizplumbing.example", id: "marco@ruizplumbing.example" },
    title: "Invoice #2291 &ndash; kitchen sink repair", snippet: cut(marco), body: marco, at: NOW - 5 * HOUR, url: "https://mail.google.com" },
  { id: "gmail:priya", app: "gmail", kind: "reply", reply_expected: false, from: { name: "Priya Raman", handle: "priya@northwind.example", id: "priya@northwind.example" },
    title: "FW: Q4 numbers", snippet: cut(priya), body: priya, at: NOW - 2 * HOUR, url: "https://mail.google.com" },
  { id: "gmail:worst", app: "gmail", kind: "reply",
    from: { name: "jonathan.featherstonehaugh-whittington@northwind-industries-holdings.example", handle: "jonathan.featherstonehaugh-whittington@northwind-industries-holdings.example", id: "jonathan.featherstonehaugh-whittington@northwind-industries-holdings.example" },
    title: "RE: RE: Fwd: [EXTERNAL] Re: Northwind Industries Holdings &mdash; Q4 reconciliation &amp; board pack (v12 FINAL final) &#8212; action needed", snippet: cut(worst), body: worst, at: NOW - 50 * MIN, url: "https://mail.google.com" },
  { id: "gmail:empty", app: "gmail", kind: "reply", from: { name: "Sam Lee", handle: "sam@northwind.example", id: "sam@northwind.example" },
    title: "(no subject)", at: NOW - 4 * HOUR, url: "https://mail.google.com" },
  { id: "gmail:wang", app: "gmail", kind: "reply", from: { name: "王小明", handle: "xiaoming@example.cn", id: "xiaoming@example.cn" },
    title: "回复：下周的会议时间", snippet: "下周二下午三点可以吗？我们需要确认一下预算。", body: "下周二下午三点可以吗？我们需要确认一下预算。", at: NOW - 7 * HOUR, url: "https://mail.google.com" },
  { id: "outlook:lin", app: "outlook", kind: "reply", from: { name: "Lin Okafor", handle: "lin@contoso.example", id: "lin@contoso.example" },
    title: "Re: Offsite venue", snippet: "We have two options for the offsite. Can you pick one by Monday? The Presidio has the better room but costs $1,200 more.", at: NOW - 9 * HOUR },
  { id: "slack:D02:1", app: "slack", kind: "mention", from: { name: "Sam Lee", handle: "U02SAM", id: "U02SAM" }, title: "Direct message",
    snippet: "did the pricing page copy land? Legal wants a look by Wednesday.", body: "did the pricing page copy land? Legal wants a look by Wednesday.", at: NOW - 80 * MIN, url: "https://northwind.slack.com/archives/D02/p1" },
  { id: "slack:C08:2", app: "slack", kind: "mention", from: { name: "Maya Patel", handle: "U03MAYA", id: "U03MAYA" }, title: "#remy-launch",
    snippet: "@you can we move the launch review to Thursday? <https://linear.app/remy/issue/REM-230|REM-230> is still open", body: "<@U01KARAN> can we move the launch review to Thursday? <https://linear.app/remy/issue/REM-230|REM-230> is still open", at: NOW - 50 * MIN, url: "https://northwind.slack.com/archives/C08/p2" },
  { id: "github:41", app: "github", kind: "review", from: { name: "maya-dev", handle: "maya-dev", id: "maya-dev" }, title: "Per-user homes and billing", snippet: "hunchobarney/remy", at: NOW - 2 * HOUR, url: "https://github.com/hunchobarney/remy/pull/41" },
  { id: "linear:REM-230", app: "linear", kind: "assigned", title: "REM-230 Fix the sign-in loop on Fire TV", snippet: "Todo", at: NOW - 20 * HOUR, url: "https://linear.app/remy/issue/REM-230" },
  { id: "linear:REM-212", app: "linear", kind: "due", title: "REM-212 Ship the Home window prototype", snippet: "In Progress", at: NOW - 6 * DAY, due_at: Date.UTC(2026, 11, 11, 7, 59, 59), url: "https://linear.app/remy/issue/REM-212" },
  { id: "linear:REM-199", app: "linear", kind: "due", title: "REM-199 Renew the Apple developer certificate", snippet: "Todo", at: NOW - 20 * DAY, due_at: Date.UTC(2026, 11, 8, 7, 59, 59), url: "https://linear.app/remy/issue/REM-199" },
  { id: "googlecalendar:qp", app: "googlecalendar", kind: "invite", from: { name: "Sam Lee", handle: "sam@northwind.example", id: "sam@northwind.example" }, title: "Quarterly planning",
    at: NOW - 5 * HOUR, due_at: Date.UTC(2026, 11, 17, 18, 0), clash: "Standup", url: "https://calendar.google.com" },
  { id: "googlecalendar:offsite", app: "googlecalendar", kind: "invite", from: { name: "Lin Okafor", handle: "lin@contoso.example", id: "lin@contoso.example" }, title: "Team offsite &amp; dinner",
    at: NOW - 30 * HOUR, due_at: Date.UTC(2026, 11, 18, 8, 0), all_day: true, url: "https://calendar.google.com" },
  { id: "gmail:jordan", app: "gmail", kind: "waiting", from: { name: "Jordan Park", handle: "jordan@parklegal.example", id: "jordan@parklegal.example" }, title: "Re: Contract redlines",
    snippet: cut(jordan), body: jordan, at: NOW - 4 * DAY, sent_at: NOW - 4 * DAY, url: "https://mail.google.com" },
  { id: "gmail:promise:m9", app: "gmail", kind: "promised", from: { name: "Sam Lee", handle: "sam@northwind.example", id: "sam@northwind.example" }, title: "Send Sam the Q4 deck",
    snippet: "You: “I'll send you the Q4 deck today once finance signs off.”", at: NOW - 30 * HOUR, sent_at: NOW - 30 * HOUR, due_at: Date.UTC(2026, 11, 11, 7, 59, 59), url: "https://mail.google.com" },
];
