import { type AppRead, automated, DAY, type Detail, endOfDay, type Execute, feedFailure, type FeedItem, type FileRef, googleCalendarPage, type GoogleEvent,
  type Kept, line, list, mailbox, type Message, own, person, type Proof, recipient, type Related, same, sender, type SlackMatch, type SlackSearch, slackUser, time } from "./feed-core.ts";
import { bulkHeaders, clutterCategories, gmailAddresses, gmailHeaders, gmailLabels, marketingAddress } from "./gmail-metadata.ts";
import { gmailMailKind } from "./mail-kind.ts";
import { DisputedCopy, gmailId, messageAt, messageId, messageThrough, type Raw, sentRows, uniqueSent, sentReceipt, type UnsentDraft, unsentDraft } from "./mail-read.ts";
import { type IncomingMail, mailBody, MAIL_HISTORY_DAYS, mailSettled, type MailSource } from "./mail-source.ts";
import { outlookMailDetail, readOutlookMail } from "./outlook-mail.ts";

/** His Gmail of the last two weeks, sent and received, read for threads he's still waiting on: one more call per Gmail refresh. */
const WAITING_QUERY = "newer_than:14d {in:sent category:primary (category:updates newer_than:3d -from:me)} -in:chats";
const GMAIL_UNREAD = "in:inbox is:unread newer_than:3d -from:me";
const GMAIL_REPLY_MAX = 20;
export const GMAIL_HEADER_AGE = 3 * DAY;
const WAITING_MAX = 10;
const THREAD_MAX = 10;
const FILES_MAX = 10;
const HISTORY_MAX = 3;
/** How far before a send its copy in Slack may be stamped, for clocks that disagree. */
const SENT_SLACK_MS = 2 * 60 * 1000;

type MessagePage = { messages?: unknown } | null;
type SlackMessage = Record<string, unknown> & { user_profile?: { real_name?: unknown; display_name?: unknown } };
type Pull = Record<string, unknown> & { user?: { login?: unknown }; html_url?: string };
type Issue = Record<string, unknown> & { state?: { name?: unknown }; url?: string };

/** An email as a card's conversation shows it. */
export const mailMessage = (raw: Raw, url?: string): Message => {
  const from = person(raw.sender) ?? { name: "Unknown" };
  return { from: { name: from.name, ...(from.handle ? { email: from.handle } : {}), ...(labelled(raw, "SENT") ? { you: true } : {}) },
    at: time(raw.messageTimestamp, 0), text: own(raw.messageText ?? raw.preview?.body), app: "gmail", url };
};

export const labelled = (message: Raw, label: string) => Array.isArray(message.labelIds) && message.labelIds.includes(label);
export const gmailMachine = (from: FeedItem["from"], promotions = false) => automated(from) || marketingAddress(from?.handle ?? "", promotions);

/** The addresses he has written to in `messages`, leaving out machines. */
function correspondents(messages: Raw[]): Set<string> {
  const known = new Set<string>();
  for (const message of messages) {
    if (!labelled(message, "SENT")) continue;
    const addressed = Array.isArray(message.to) ? message.to : [message.to];
    for (const value of addressed) {
      for (const address of String(value ?? "").match(/(?:"[^"]*"|[^,"])+/g) ?? []) {
        const handle = mailbox(address)?.handle.toLowerCase();
        if (handle && gmailAddresses(handle).includes(handle) && !gmailMachine({ name: handle, handle })) known.add(handle);
      }
    }
  }
  return known;
}

async function gmailReplies(run: Execute, now: number, cache: (key: string, find: () => Promise<string>) => Promise<string>, unread: Raw[], recent: Raw[]) {
  const known = correspondents(recent);
  const contacts = [...known].slice(0, GMAIL_REPLY_MAX);
  let incomplete = false;
  const promoted = contacts.length ? await run("GMAIL_FETCH_EMAILS", {
    query: `${GMAIL_UNREAD} category:promotions {${contacts.map((handle) => `from:"${handle}"`).join(" ")}}`,
    max_results: GMAIL_REPLY_MAX, include_payload: false, verbose: false,
  }).catch((error) => {
    console.error(JSON.stringify({ event: "feed_headers_failed", app: "gmail", stage: "promotions", ...feedFailure(error) }));
    incomplete = true;
  }) : undefined;
  const knownPromotions = list((promoted as MessagePage)?.messages).filter((one) => known.has(mailbox(one.sender)?.handle.toLowerCase() ?? ""));
  const candidates = new Map<string, { message: Raw; from: NonNullable<FeedItem["from"]>; person: boolean }>();
  for (const message of [...unread, ...knownPromotions]) {
    const author = mailbox(message.sender);
    if (!author) continue;
    const from = { ...author, id: author.handle.toLowerCase() };
    const labels = gmailLabels(message);
    const kinds = clutterCategories(labels);
    const { home, person } = gmailMailKind(message, from, known.has(from.id));
    if (!message.messageId || !message.threadId || labels.has("SPAM") || labels.has("SENT")
      || gmailMachine(from, kinds.includes("promotions")) || kinds.some((kind) => kind !== "promotions" || !known.has(from.id))
      || bulkHeaders(gmailHeaders(message)) || !home) continue;
    candidates.set(String(message.messageId), { message, from, person });
  }
  const newest = [...candidates].sort(([, a], [, b]) => Number(b.person) - Number(a.person) || time(b.message.messageTimestamp, now) - time(a.message.messageTimestamp, now)).slice(0, GMAIL_REPLY_MAX);
  const verified = await Promise.all(newest.map(async ([id, { message, from, person }]): Promise<Kept | undefined> => {
    const status = await cache(`gmail:headers:${id}`, async () => {
      const inline = Array.isArray(message.payload?.headers) ? gmailHeaders(message.payload.headers) : undefined;
      const headers = inline?.has("from") ? inline : gmailHeaders(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "metadata" }));
      const author = mailbox(headers.get("from"));
      if (!author?.handle) {
        incomplete = true;
        return "";
      }
      return bulkHeaders(headers) || author.handle.toLowerCase() !== from.id ? "blocked" : "clear";
    }).catch((error) => {
      console.error(JSON.stringify({ event: "feed_headers_failed", app: "gmail", stage: "metadata", ...feedFailure(error) }));
      incomplete = true;
    });
    if (status !== "clear") return undefined;
    return {
      id: `gmail:${id}`, app: "gmail", kind: "reply", from, ...(person ? {} : { reply_expected: false }),
      title: line(message.subject, 200) ?? "(no subject)", snippet: line(message.preview?.body ?? message.messageText),
      at: time(message.messageTimestamp, now), url: `https://mail.google.com/mail/u/0/#inbox/${message.threadId}`,
      ref: { message: id, thread: String(message.threadId) },
    };
  }));
  return { verified: verified.filter((item): item is Kept => item !== undefined), incomplete };
}

export function gmailSentTimes(recent: Raw[]): Map<string, number> {
  const latestSent = new Map<string, number>();
  for (const message of recent) if (gmailId(message.threadId) && labelled(message, "SENT")) {
    latestSent.set(message.threadId, Math.max(latestSent.get(message.threadId) ?? 0, time(message.messageTimestamp, 0)));
  }
  return latestSent;
}

export function incomingMail(unread: Raw[], recent: Raw[], verified: Kept[], now: number,
  scan?: { cutoff: number; olderRepliesVerified: boolean }, latestSent = gmailSentTimes(recent)): IncomingMail[] {
  const canReply = new Set(verified.map((item) => item.id));
  const threads = new Map<string, IncomingMail>();
  const messages = scan ? recent : [...unread, ...recent.filter((item) => Array.isArray(item.labelIds) && !labelled(item, "UNREAD"))];
  const known = correspondents(recent);
  for (const message of messages) {
    if (!gmailId(message.messageId) || !gmailId(message.threadId) || (scan && !Array.isArray(message.labelIds))) continue;
    const labels = gmailLabels(message);
    if (["SPAM", "TRASH", "SENT", "DRAFT"].some((label) => labels.has(label))
      || (!scan && clutterCategories(labels).some((kind) => kind !== "updates"))) continue;
    const at = time(message.messageTimestamp, 0);
    if (!at || at > now || (!scan && at < now - GMAIL_HEADER_AGE) || at <= (latestSent.get(message.threadId) ?? 0)
      || at <= (threads.get(message.threadId)?.at ?? 0)) continue;
    const author = mailbox(message.sender);
    if (!author) continue;
    const from = { ...author, id: author.handle.toLowerCase() };
    const verdict = gmailMailKind(message, from, known.has(from.id));
    if (!verdict.home) continue;
    const id = `gmail:${message.messageId}`;
    threads.set(message.threadId, {
      id, thread: message.threadId, from, at, labels: [...labels], ...(known.has(from.id) ? { known: true as const } : {}), kind: verdict.kind, canReply: verdict.person && (scan
        ? (at > scan.cutoff || scan.olderRepliesVerified) && !gmailMachine(from) && !bulkHeaders(gmailHeaders(message)) : canReply.has(id)),
      subject: line(message.subject, 200) ?? "(no subject)", text: line(own(message.messageText || message.preview?.body), 900) ?? "",
      ...(message.messageText ? { body: mailBody(message.messageText) } : {}),
    });
  }
  return [...threads.values()].sort((a, b) => b.at - a.at);
}

/** His Gmail threads whose latest message is his, a day to two weeks old, newest first: who owes him a reply. One that plainly answers or thanks them is owed none. */
function unanswered(messages: Raw[], now: number): Kept[] {
  const last = new Map<string, Raw>();
  for (const message of messages) {
    const thread = String(message.threadId ?? "");
    const held = last.get(thread);
    if (thread && (!held || time(message.messageTimestamp, 0) > time(held.messageTimestamp, 0))) last.set(thread, message);
  }
  return [...last.values()].flatMap((message): Kept[] => {
    const at = time(message.messageTimestamp, 0);
    const to = recipient(message.to);
    const text = String(message.preview?.body ?? message.messageText ?? "").trim();
    const answering = messages.some((other) => String(other.threadId) === String(message.threadId) && !labelled(other, "SENT") && time(other.messageTimestamp, 0) < at);
    if (!labelled(message, "SENT") || !to || now - at < DAY || now - at > 14 * DAY || gmailMachine(to) || mailSettled(message.messageText ? own(message.messageText) : text, answering)
      || to.handle.toLowerCase() === person(message.sender)?.handle?.toLowerCase()) return [];
    return [{
      id: `gmail:${message.messageId}`, app: "gmail", kind: "waiting", from: sender(to), title: line(message.subject, 200) ?? "(no subject)",
      snippet: line(text), at, sent_at: at, url: `https://mail.google.com/mail/u/0/#sent/${message.threadId}`,
      ref: { message: String(message.messageId), thread: String(message.threadId) },
    }];
  }).sort((a, b) => b.at - a.at).slice(0, WAITING_MAX);
}

/** What kind of file a MIME type or a name says it is. */
export function fileKind(mime: unknown, name: unknown): FileRef["kind"] {
  const type = `${String(mime ?? "").toLowerCase()} ${String(name ?? "").toLowerCase()}`;
  if (/pdf/.test(type)) return "pdf";
  if (/presentation|powerpoint|keynote|\.pptx?\b|\.key\b/.test(type)) return "slides";
  if (/spreadsheet|excel|csv|\.xlsx?\b|\.numbers\b/.test(type)) return "sheet";
  if (/^image\//.test(type) || /\.(png|jpe?g|gif|heic|webp)\b/.test(type)) return "image";
  if (/document|msword|^text\/|\.docx?\b|\.pages\b|\.txt\b|\.md\b/.test(type)) return "doc";
  return "file";
}

/** The rules: for each app, the one read that finds what's waiting on the person, and how a "done" is told to the app. */
export const SOURCES: Record<string, {
  kinds: readonly FeedItem["kind"][];
  read(run: MailSource["run"], now: number, cache: (key: string, find: () => Promise<string>) => Promise<string>, timeZone: string, deadline?: AbortSignal): Promise<AppRead>;
  done?(run: Execute, item: Kept): Promise<unknown>;
  /** Sends `text` as the person's reply in the item's own thread, to whoever wrote it, and says whether the app showed it landed. */
  reply?(run: Execute, item: Kept, text: string): Promise<Proof>;
  /** Whether `text` is already in the item's thread as the person's own message since `since`: its proof, or undefined; throws when it can't tell. */
  sent?(run: Execute, item: Kept, text: string, since: number, disputed?: (through: number, at: number, other?: string) => boolean, reviewed?: string[], inspect?: (all: Raw[]) => void): Promise<Proof | undefined>;
  /** The item's conversation, the files in it and earlier threads with the same person, for feed.detail. */
  detail?(run: Execute, item: Kept, cache: (key: string, find: () => Promise<string>) => Promise<string>): Promise<Detail & { /** The unsent drafts in the conversation. */ drafts?: UnsentDraft[] }>;
}> = {
  outlook: {
    kinds: ["reply", "waiting"],
    read: (run, now, _cache, _timeZone, deadline) => readOutlookMail(run, now, { olderDays: MAIL_HISTORY_DAYS, deadline }),
    detail: outlookMailDetail,
  },
  gmail: {
    kinds: ["reply", "waiting", "promised"],
    async read(run, now, cache) {
      const [data, outbox] = await Promise.all([
        run("GMAIL_FETCH_EMAILS", { query: `${GMAIL_UNREAD} {category:primary category:updates}`, max_results: 30, include_payload: false, verbose: false }),
        run("GMAIL_FETCH_EMAILS", { query: WAITING_QUERY, max_results: 50, include_payload: false, verbose: false }).catch((error) => {
          console.error(JSON.stringify({ event: "feed_waiting_failed", app: "gmail", ...feedFailure(error) }));
          return undefined;
        }),
      ]);
      const inbox = data as { messages?: unknown; resultSizeEstimate?: unknown; nextPageToken?: unknown; next_page_token?: unknown } | null;
      const sent = outbox as { messages?: unknown; resultSizeEstimate?: unknown } | null;
      if (!Array.isArray(inbox?.messages) && inbox?.resultSizeEstimate !== 0) throw new Error("Gmail didn't return an inbox list.");
      const recent = list(sent?.messages);
      const people = inbox?.nextPageToken || inbox?.next_page_token
        ? await run("GMAIL_FETCH_EMAILS", { query: `${GMAIL_UNREAD} category:primary`, max_results: 30, include_payload: false, verbose: false }).catch((error) => {
          console.error(JSON.stringify({ event: "feed_people_failed", app: "gmail", ...feedFailure(error) }));
          return undefined;
        }) as { messages?: unknown } | null | undefined : null;
      const unread = [...new Map([...list(inbox?.messages), ...list(people?.messages)].map((message) => [String(message.messageId), message])).values()];
      const { verified, incomplete: unsure } = await gmailReplies(run, now, cache, unread, recent);
      const incomplete = unsure || people === undefined;
      const replied = new Set(verified.map((item) => item.ref?.thread));
      const items = [...verified, ...unanswered(recent, now).filter((item) => !replied.has(item.ref?.thread))];
      return { items, mail: incomingMail(unread, recent, verified, now), ...(incomplete || (!Array.isArray(sent?.messages) && sent?.resultSizeEstimate !== 0) ? { incomplete: true as const } : {}) };
    },
    done: (run, item) => run("GMAIL_ADD_LABEL_TO_EMAIL", { message_id: item.ref?.message, remove_label_ids: ["UNREAD"] }),
    async reply(run, item, text) {
      if (!item.ref?.thread || !item.from?.handle) throw new Error("That email can't be answered here.");
      const sent = await run("GMAIL_REPLY_TO_THREAD", { thread_id: item.ref.thread, recipient_email: item.from.handle, message_body: text, is_html: false, include_signature: false }) as Raw | null;
      const thread = item.ref.thread;
      return { verified: sentReceipt(sent, thread),
        ...(!item.gmailMulti ? { proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${thread}` } } : {}) };
    },
    async sent(run, item, text, since, disputed, reviewed, inspect) {
      if (!item.ref?.thread || !item.from?.handle) throw new Error("That email can't be answered here.");
      const rows = await sentRows(run, { thread: item.ref.thread });
      const copies = rows.filter((message) => labelled(message, "SENT"));
      let other: string | null | undefined;
      const found = await uniqueSent(copies, { key: item.id, account: item.gmailAccount ?? "", thread: item.ref.thread, subject: "", text, to: [item.from.handle] }, since, run, item.at, (message) => time(message.messageTimestamp, 0), undefined, undefined, (text) => { other = other === undefined ? text : null; });
      if (!found) {
        if (inspect && (rows.some((row) => !messageId(row)) || new Set(rows.map((row) => messageId(row))).size !== rows.length)) throw new Error("Gmail did not identify every message.");
        inspect?.(rows);
        return;
      }
      const through = messageThrough(found);
      const seen = new Set(reviewed ?? [item.ref.message]);
      for (const row of rows) {
        if (labelled(row, "SENT") || labelled(row, "DRAFT")) continue;
        const id = messageId(row), at = messageAt(row);
        if (!id || !at || (!seen.has(id) && messageThrough(row) >= (seen.size ? Math.min(item.at, since) : since) && at <= through)) throw new DisputedCopy("Another message could have been answered");
      }
      if (disputed?.(through, messageAt(found), other ?? undefined)) throw new DisputedCopy("Another send could match this copy");
      return { verified: true, ...(!item.gmailMulti ? { proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${item.ref.thread}` } } : {}) };
    },
    async detail(run, item) {
      const threadId = item.ref?.thread;
      if (!threadId) return {};
      const handle = item.from?.handle?.replace(/[^\w.+@-]/g, "");
      const [data, past] = await Promise.all([
        run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: threadId }) as Promise<MessagePage>,
        handle ? (run("GMAIL_FETCH_EMAILS", { query: `from:${handle} OR to:${handle}`, max_results: 10, include_payload: false, verbose: false }) as Promise<MessagePage>).catch((error) => {
          console.error(JSON.stringify({ event: "feed_history_failed", app: "gmail", error: error instanceof Error ? error.name : "error" }));
          return undefined;
        }) : undefined,
      ]);
      if (!Array.isArray(data?.messages)) throw new Error("Gmail didn't list the thread.");
      const url = item.gmailMulti ? undefined : `https://mail.google.com/mail/u/0/#all/${threadId}`;
      const [drafts, written]: Raw[][] = [true, false].map((draft) => list(data.messages).filter((message) => labelled(message, "DRAFT") === draft));
      const messages = written.sort((a, b) => time(a.messageTimestamp, 0) - time(b.messageTimestamp, 0)).slice(-THREAD_MAX);
      const earlier = new Map<string, Related>();
      for (const message of list(past?.messages)) {
        const thread = String(message.threadId ?? "");
        if (!thread || thread === threadId || earlier.has(thread) || earlier.size >= HISTORY_MAX) continue;
        const at = time(message.messageTimestamp, 0);
        earlier.set(thread, { kind: "thread", app: "gmail", title: line(message.subject, 200) ?? "(no subject)", ...(at ? { at } : {}),
          ...(!item.gmailMulti ? { url: `https://mail.google.com/mail/u/0/#all/${thread}` } : {}) });
      }
      return {
        thread: messages.map((message) => mailMessage(message, url)),
        seen: written.map((message) => String(message.messageId ?? "")).filter(gmailId),
        files: messages.flatMap((message) => list(message.attachmentList).filter((file) => file.filename).map((file): FileRef => ({
          name: String(file.filename).slice(0, 200), kind: fileKind(file.mimeType, file.filename), app: "gmail", where: "Email attachment",
          ...(Number(file.size) > 0 ? { size: Number(file.size) } : {}), url,
        }))).slice(0, FILES_MAX),
        history: [...earlier.values()],
        drafts: drafts.map(unsentDraft),
      };
    },
  },
  slack: {
    kinds: ["mention", "promised"],
    async read(run, now, cache) {
      const me = await cache("slack:me", async () => slackUser(await run("SLACK_WHO_AM_I", {})));
      if (!me) throw new Error("Slack didn't say who you are.");
      const data = await run("SLACK_SEARCH_MESSAGES", { query: `<@${me}>`, sort: "timestamp", sort_dir: "desc", count: 20 }) as SlackSearch;
      if (!Array.isArray(data?.messages?.matches)) throw new Error("Slack didn't return a message list.");
      const matches: SlackMatch[] = list(data.messages.matches);
      return matches.filter((match) => match.user !== me && now - time(match.ts, 0) <= 3 * DAY).map((match) => {
        const thread = /[?&]thread_ts=([\d.]+)/.exec(String(match.permalink ?? ""))?.[1];
        return {
        id: `slack:${match.channel?.id}:${match.ts}`, app: "slack", kind: "mention",
        from: match.username || match.user ? { name: String(match.username || match.user), ...(match.user ? { id: String(match.user) } : {}) } : undefined,
        title: match.channel?.is_im ? "Direct message" : match.channel?.name ? `#${match.channel.name}` : "Slack",
        snippet: line(String(match.text ?? "").replace(/<@[A-Z0-9]+>/g, "@you")), at: time(match.ts, now), url: match.permalink,
        ref: { channel: String(match.channel?.id), ts: String(match.ts), ...(match.channel?.is_im ? { im: "1" } : {}), ...(thread ? { thread } : {}) },
        };
      });
    },
    async reply(run, item, text) {
      const channel = item.ref?.channel;
      if (!channel) throw new Error("That message can't be answered here.");
      const thread = item.ref?.thread ?? (item.ref?.im ? undefined : item.ref?.ts);
      const sent = await run("SLACK_SEND_MESSAGE", { channel, markdown_text: text, ...(thread ? { thread_ts: thread } : {}) }) as { ts?: unknown } | null;
      const ts = typeof sent?.ts === "string" ? sent.ts : undefined;
      const origin = /^https:\/\/[^/]+\.slack\.com/.exec(String(item.url ?? ""))?.[0];
      return { verified: Boolean(ts), ...(ts && origin ? { proof: { label: "Open in Slack",
        url: `${origin}/archives/${channel}/p${ts.replace(".", "")}${thread ? `?thread_ts=${thread}&cid=${channel}` : ""}` } } : {}) };
    },
    async sent(run, item, text, since) {
      const channel = item.ref?.channel;
      if (!channel) throw new Error("That message has no channel.");
      const thread = item.ref?.thread ?? (item.ref?.im ? undefined : item.ref?.ts);
      const me = slackUser(await run("SLACK_WHO_AM_I", {}));
      if (!me) throw new Error("Slack didn't say who you are.");
      const oldest = ((since - SENT_SLACK_MS) / 1000).toFixed(6);
      const data = await run(thread ? "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION" : "SLACK_FETCH_CONVERSATION_HISTORY",
        { channel, ...(thread ? { ts: thread } : {}), oldest, limit: 100 }) as MessagePage;
      if (!Array.isArray(data?.messages)) throw new Error("Slack didn't list the conversation.");
      const match = list(data.messages).find((message) => message.user === me && time(message.ts, 0) >= since - SENT_SLACK_MS && same(message.text, text));
      if (!match) return undefined;
      const origin = /^https:\/\/[^/]+\.slack\.com/.exec(String(item.url ?? ""))?.[0];
      const ts = String(match.ts);
      return { verified: true, ...(origin ? { proof: { label: "Open in Slack",
        url: `${origin}/archives/${channel}/p${ts.replace(".", "")}${thread ? `?thread_ts=${thread}&cid=${channel}` : ""}` } } : {}) };
    },
    async detail(run, item, cache) {
      const channel = item.ref?.channel;
      if (!channel || !item.ref?.ts) return {};
      const me = await cache("slack:me", async () => slackUser(await run("SLACK_WHO_AM_I", {})));
      const thread = item.ref.thread ?? (item.ref.im ? undefined : item.ref.ts);
      const data = await run(thread ? "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION" : "SLACK_FETCH_CONVERSATION_HISTORY",
        thread ? { channel, ts: thread, limit: THREAD_MAX } : { channel, latest: item.ref.ts, inclusive: true, limit: THREAD_MAX }) as MessagePage;
      if (!Array.isArray(data?.messages)) throw new Error("Slack didn't list the conversation.");
      const messages: SlackMessage[] = list(data.messages).sort((a, b) => time(a.ts, 0) - time(b.ts, 0)).slice(-THREAD_MAX);
      return {
        thread: messages.map((message): Message => {
          const user = message.user ? String(message.user) : undefined;
          const name = message.user_profile?.real_name || message.user_profile?.display_name || (user && user === item.from?.id ? item.from.name : undefined)
            || (user && user === me ? "You" : message.username) || "Someone";
          return { from: { name: String(name), ...(user && user === me ? { you: true } : {}) }, at: time(message.ts, 0),
            text: String(message.text ?? "").replace(/<@([A-Z0-9]+)>/g, (_, id) => (id === me ? "@you" : "@someone")).slice(0, 2000), app: "slack", where: item.title, ...(item.url ? { url: item.url } : {}) };
        }),
        files: messages.flatMap((message) => list(message.files).filter((file) => file.name || file.title).map((file): FileRef => ({
          name: String(file.name || file.title).slice(0, 200), kind: fileKind(file.mimetype, file.name), app: "slack", where: item.title,
          ...(Number(file.size) > 0 ? { size: Number(file.size) } : {}), ...(file.permalink ? { url: String(file.permalink) } : {}),
        }))).slice(0, FILES_MAX),
      };
    },
  },
  github: {
    kinds: ["review"],
    async read(run, now) {
      const data = await run("GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", { q: "is:open is:pr review-requested:@me archived:false", sort: "updated", order: "desc", per_page: 20, response_detail: "full" }) as { items?: unknown } | null;
      if (!Array.isArray(data?.items)) throw new Error("GitHub didn't return a review list.");
      return list(data.items).map((pull: Pull) => ({
        id: `github:${pull.id}`, app: "github", kind: "review", from: pull.user?.login ? { name: String(pull.user.login), handle: String(pull.user.login), id: String(pull.user.login) } : undefined,
        title: line(pull.title, 200) ?? `#${pull.number}`, snippet: line(String(pull.repository_url ?? "").split("/repos/")[1]),
        at: time(pull.updated_at, now), url: pull.html_url,
      }));
    },
  },
  linear: {
    kinds: ["assigned", "due"],
    async read(run, now, cache, timeZone) {
      const me = await cache("linear:me", async () => String((await run("LINEAR_GET_CURRENT_USER", {}) as { user?: { id?: unknown } } | null)?.user?.id ?? ""));
      if (!me) throw new Error("Linear didn't say who you are.");
      const data = await run("LINEAR_LIST_LINEAR_ISSUES", { assignee_id: me, first: 50 }) as { issues?: unknown } | null;
      if (!Array.isArray(data?.issues)) throw new Error("Linear didn't return an issue list.");
      return list(data.issues).filter((issue) => !issue.completedAt && !issue.canceledAt).flatMap((issue: Issue): Kept[] => {
        const due = issue.dueDate ? endOfDay(String(issue.dueDate), timeZone) : NaN;
        const kind = Number.isFinite(due) && due - now <= 2 * DAY ? "due" : now - time(issue.createdAt, 0) <= 2 * DAY ? "assigned" : undefined;
        if (!kind) return [];
        return [{
          id: `linear:${issue.identifier ?? issue.id}`, app: "linear", kind, title: [issue.identifier, line(issue.title, 200)].filter(Boolean).join(" "),
          snippet: line(issue.state?.name), at: time(issue.createdAt, now), ...(Number.isFinite(due) ? { due_at: due } : {}), url: issue.url,
        }];
      });
    },
  },
  googlecalendar: {
    kinds: ["invite"],
    async read(run, now) {
      const data = await run("GOOGLECALENDAR_EVENTS_LIST", {
        calendarId: "primary", timeMin: new Date(now).toISOString(), timeMax: new Date(now + 14 * DAY).toISOString(), singleEvents: true, maxResults: 50,
      });
      const page = googleCalendarPage(data);
      const events = page.rows.filter((event) => event.status !== "cancelled");
      const answer = (event: GoogleEvent) => list(event.attendees).find((attendee) => attendee.self)?.responseStatus;
      const span = (event: GoogleEvent) => [time(event.start?.dateTime, NaN), time(event.end?.dateTime, NaN)];
      const mine = events.filter((event) => event.organizer?.self || answer(event) === "accepted" || answer(event) === "tentative" || !list(event.attendees).length);
      const items = events.filter((event) => !event.organizer?.self && answer(event) === "needsAction").map((event): Kept => {
        const [start, end] = span(event);
        const clash = mine.find((other) => { const [from, to] = span(other); return from < end && to > start; });
        return {
          id: `googlecalendar:${event.id}`, app: "googlecalendar", kind: "invite",
          from: event.organizer ? sender({ name: String(event.organizer.displayName || event.organizer.email), handle: event.organizer.email }) : undefined,
          title: line(event.summary, 200) ?? "(no title)", at: time(event.created, now), due_at: time(event.start?.dateTime ?? event.start?.date, now),
          ...(Number.isFinite(time(event.end?.dateTime ?? event.end?.date, NaN)) ? { end_at: time(event.end?.dateTime ?? event.end?.date, NaN) } : {}),
          ...(event.start?.date && !event.start?.dateTime ? { all_day: true } : {}),
          ...(event.recurringEventId ? { series: String(event.recurringEventId) } : {}),
          url: event.htmlLink, ref: { event: String(event.id), calendar: "primary" }, ...(clash ? { clash: line(clash.summary, 80) ?? "(no title)" } : {}),
        };
      });
      return page.malformed || page.cursor ? { items, incomplete: true } : items;
    },
  },
};
