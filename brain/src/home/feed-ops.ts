import type { Followup } from "../bot-followups.ts";
import { type ContactWork, contactWork, type KnownName } from "../contacts.ts";
import { type AccountRoute, type AppAction, connectionKey, ComposioError } from "../apps.ts";
import { CALENDAR_APPS, localDay, Refusal } from "../calendar.ts";
import { type FeedItem, type Kept, type ReadCheck, ReadFailure, feedFailure } from "../feed.ts";
import { type Judged, judgeMail } from "../mail-judge.ts";
import { triage } from "../triage.ts";
import type { OpenMail, RecentMail } from "../recent-mail.ts";
import { sha256 } from "../homes.ts";
import type { MailAnswer } from "../mail-contract.ts";
import { MailDesk, type Over } from "../mail-desk.ts";
import { type SavedReply, unchanged } from "../saved-replies.ts";
import type { MailSource } from "../mail-source.ts";
import { RANK, type Rank } from "../line.ts";
import { keysClient } from "../keys.ts";
import { retrying } from "../bulk.ts";
import * as rows from "../did.ts";
import { APP_NAMES, DRAFTS_AT_ONCE } from "./constants.ts";
import { attached, drafts, sameKeys } from "./helpers.ts";
import type { MailServices } from "./mail-services.ts";

type FeedHost = Pick<MailServices,
  | "bots" | "budget" | "cloudReads" | "deskOf" | "did" | "drafting" | "feed" | "feedChanged" | "feedNow"
  | "followups" | "gmailInventory" | "gmailInventoryRead" | "gmailUnlinks" | "gone" | "homeCtx" | "homeEnv"
  | "inLine" | "invites" | "judgeOpen" | "lateFeed" | "lateFeeds" | "lines" | "mail" | "mailDeskFor"
  | "mailJudge" | "mailNews" | "mailTaught" | "mailUpdates" | "mailWaits" | "pendingAction" | "pendingConfirm"
  | "pendingNode" | "promiseReader" | "pushApps" | "pushToSocket" | "recentMail" | "refeed"
  | "retireMailboxes" | "retireQuestion" | "scopedMail" | "tellReplied" | "updateGeneration" | "wiped"
  | "withMailReply" | "withSaved"
>;

/** `judged` is null where the caller lays the mail judgment over the items itself. */
export function withMailReply(host: FeedHost, item: FeedItem, judged: boolean | null = host.recentMail.expects(item.id)): FeedItem {
  if ((item.app !== "gmail" && item.app !== "outlook") || item.kind !== "reply") return item;
  const unasked = item.saved_reply ? {} : { draft: undefined };
  if (host.feed.mailAnswered(item.id) || host.mailTaught.says(item.id) === false) return { ...item, reply_expected: false, ...unasked };
  if (item.reply_expected === false) return { ...item, ...unasked };
  let reply_expected = judged;
  try { reply_expected ??= host.mail.get(item.id, item.at)?.reply_expected ?? null; }
  catch (error) { console.warn(JSON.stringify({ event: "feed_mail_state_failed", app: item.app, ...feedFailure(error) })); }
  return { ...item, reply_expected, ...(reply_expected === false ? unasked : {}) };
}

/** Needs you after the mail is judged: what deserves an answer leads, what doesn't goes, and an unanswered ask the feed's own window missed joins. */
function withJudgment(host: FeedHost, items: FeedItem[], rows: RecentMail[]): FeedItem[] {
  const judged = new Map(rows.map((row) => [row.id, row]));
  const soon = Date.now() + 2 * 86_400_000;
  const asks = ({ mail_kind: _kind, matters: _matters, act: _act, unread: _unread, answered: _answered, needed: _needed, asks: _asks, clipped: _clipped, ...row }: RecentMail): FeedItem => ({ ...row, draft: undefined, ...host.feed.reply(row), rank: row.due_at !== undefined && row.due_at <= soon ? -2 : -1 });
  const have = new Set(items.map(({ id }) => id));
  return [...items.map((item) => {
    const row = item.kind === "reply" ? judged.get(item.id) : undefined;
    if (!row || (row.reply_expected === null && !row.needed)) return item;
    if (row.needed && row.reply_expected !== true) return { ...item, reply_expected: null, why: row.why, rank: -1 };
    return row.reply_expected ? { ...asks(row), ...item, reply_expected: true, why: row.why, ...(row.ask ? { ask: row.ask } : {}), due_at: item.due_at ?? row.due_at, rank: asks(row).rank } : { ...item, reply_expected: false, draft: undefined };
  }), ...rows.filter((row) => (row.reply_expected || row.needed) && row.matters && !row.answered && !have.has(row.id) && (row.needed === "said" || row.at > Date.now() - 14 * 86_400_000)).map(asks)];
}

/** The item behind an id he answers from: a card, or any email in his list that a person wrote. */
export function answerable(host: FeedHost, id: string): Kept | undefined {
  const listed = host.feed.item(id, true) ?? host.feed.listed(id) ?? host.feed.wasAnswering(id);
  return !listed || ("mail_kind" in listed && !(listed as { can_reply?: true }).can_reply) ? undefined : host.scopedMail(listed);
}

/** Sends the window its feed again as each slow app's read lands, so a read longer than FEED_WAIT_MS still reaches Home. */
export async function lateFeed<T extends { reading?: string[] }>(host: FeedHost, ws: WebSocket, push: () => Promise<T>): Promise<T | undefined> {
  if (host.lateFeeds.has(ws)) return;
  host.lateFeeds.add(ws);
  try {
    for (;;) {
      const running = [...host.feed.running(), ...host.recentMail.running()];
      if (running.length) await Promise.race(running);
      if (host.wiped || ws.readyState >= 2) return;
      const feed = await push();
      if (!feed.reading) return feed;
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: "feed_late_failed", ...feedFailure(error) }));
  } finally {
    host.lateFeeds.delete(ws);
  }
}

/**
 * Looks for mail that came in, went out or left the inbox, and gives every window that has a list the new one.
 * `sent`: Remy just changed Gmail itself, so there is nothing to look for.
 */
export async function lookForMail(host: FeedHost, home: string | undefined, sent = false): Promise<void> {
  const { gmail, outlook = [] } = await host.cloudReads(home, false);
  const moved = async (source: MailSource) => {
    await Promise.all([host.recentMail.moved(source), source.app === "gmail" ? host.feed.moved("gmail", source.key) : undefined]);
  };
  if (sent) await Promise.all(gmail.map(moved));
  const at = sent ? Date.now() : await host.mailNews.look([...gmail, ...outlook], moved);
  await host.refeed(home, at);
}

/** A reply he sent from Home is in Gmail: the draft it was, or took the place of, goes unless he has changed it since, and every open Mail reads that conversation again. */
export async function mailReplied(host: FeedHost, home: string | undefined, item: Kept, desk: MailDesk | undefined, text: string, used?: SavedReply, key?: string): Promise<void> {
  const thread = item.ref?.thread;
  if (!thread || !item.gmailAccount) return;
  const saved = host.feed.savedFor(item);
  // Before anything is waited for, so nothing else can send it again or save into its draft.
  const mail = { text, to: [item.from?.handle ?? ""] };
  // An older Home sends over a reply it can't show without asking him, so that one stays.
  const its = saved?.version === used?.version && (saved?.text || key || unchanged(saved?.copies[0], text));
  if (saved && its) host.feed.saved.end(saved.mailbox, thread, saved, mail);
  const over = saved && (its ? saved : used ? undefined : host.feed.saved.sent(saved.mailbox, thread, mail));
  const account = await connectionKey("gmail", item.gmailAccount);
  if (key) desk?.outbox.spend(key, account);
  const gone = over && await desk?.over(account, thread, over, key && its ? mail.to[0] : undefined);
  host.tellReplied(home, account, thread, { ...(key ? { key } : {}), ...gone });
}

/** Every open Mail lets go of the reply that's over, and reads its conversation again. */
export function tellReplied(host: FeedHost, home: string | undefined, account: string, thread: string, its: Over): void {
  if (host.wiped || !host.mailDeskFor(home)) return;
  const frame = JSON.stringify({ type: "mail.replied", account, thread, ...its } satisfies MailAnswer);
  for (const socket of host.homeCtx.getWebSockets()) if (attached(socket).home === home) host.pushToSocket(socket, frame);
}

/** A reply went from Chat or an agent through Gmail's own tools: what he had saved of it is over. */
export async function mailSentBy(host: FeedHost, home: string | undefined, { tool, account, arguments: args }: AppAction): Promise<void> {
  if (tool !== "GMAIL_REPLY_TO_THREAD" && tool !== "GMAIL_SEND_DRAFT") return;
  const said = (value: unknown) => typeof value === "string" && value ? value : undefined;
  await host.deskOf(home)?.sentElsewhere(account?.id, { thread: said(args.thread_id), draft: said(args.draft_id), text: said(args.message_body), to: said(args.recipient_email) })
    .catch((error) => console.warn(JSON.stringify({ event: "mail_reply_end_failed", ...feedFailure(error) })));
}

/** Sends every open window whose feed is older than `at` its feed again. */
export async function refeed(host: FeedHost, home: string | undefined, at: number): Promise<void> {
  await Promise.all(host.homeCtx.getWebSockets().map(async (ws) => {
    const { home: theirs, fed } = attached(ws);
    if (theirs === home && fed && fed.at <= at) await replaceFeed(host, ws, at);
  }));
}

/** Sends a window its whole feed again, and once more as each app still being read lands. */
async function replaceFeed(host: FeedHost, ws: WebSocket, since: number): Promise<void> {
  const feed = await pushFeed(host, ws, since);
  if (feed?.reading) await host.lateFeed(ws, async () => await pushFeed(host, ws, since) ?? {});
}

/**
 * Every read of the connected accounts tells this which Gmail accounts work now, and it alone decides which are gone.
 * It counts from when it is made, so an older read never brings a mailbox back.
 */
export function mailboxCheck(host: FeedHost, home: string | undefined): (active: AccountRoute[]) => Promise<void> {
  const read = ++host.gmailInventoryRead;
  const generation = host.updateGeneration;
  return async (active) => {
    const keys = new Set(await Promise.all(active.filter(({ app }) => app === "gmail").map(({ id }) => sha256(id))));
    if (generation !== host.updateGeneration || host.gmailUnlinks || read <= (host.gmailInventory?.read ?? 0)) return;
    const known = host.gmailInventory?.keys;
    host.gmailInventory = { read, keys: known && sameKeys(known, keys) ? known : keys };
    host.retireMailboxes(home, "gmail", keys, known);
  };
}

/** Stops every read of the mailboxes of `app` that aren't among `kept`, and tells the windows when there are any. */
export function retireMailboxes(host: FeedHost, home: string | undefined, app: "gmail" | "outlook", kept: ReadonlySet<string>, known: ReadonlySet<string> = new Set()): void {
  const gone = new Set([...host.mailNews.lost(app, kept), ...known].filter((key) => !kept.has(key)));
  for (const key of gone) host.feed.retireMailbox(app, key);
  if (gone.size) host.homeCtx.waitUntil(mailboxLost(host, home));
}

/** A mailbox's sign-in ended or it was removed: every window hears which, and gets a list without its mail. */
async function mailboxLost(host: FeedHost, home: string | undefined): Promise<void> {
  await host.pushApps(home).catch((error) => console.warn(JSON.stringify({ event: "apps_check_failed", ...feedFailure(error) })));
  await Promise.all(host.homeCtx.getWebSockets().filter((ws) => attached(ws).home === home).map((ws) => replaceFeed(host, ws, Date.now())
    .catch((error) => console.warn(JSON.stringify({ event: "feed_replace_failed", ...feedFailure(error) })))));
}

/** `item` without links into Gmail when more than one mailbox is connected now, since those open whichever account the browser has first. */
export function scopedMail<T extends Kept>(host: FeedHost, item: T): T {
  return item.app === "gmail" && (host.gmailInventory?.keys.size ?? 0) > 1 ? { ...item, gmailMulti: true, url: undefined } : item;
}

/** An invite he answered leaves every open window now, whether or not their feeds can be read again, and so does a question still open about it. */
export function inviteAnswered(host: FeedHost, home: string | undefined, answered: string | string[], hideMs?: number): Promise<void> {
  const ids = [answered].flat();
  for (const id of ids) host.feed.answered(id, hideMs);
  const asked = host.pendingConfirm && host.pendingAction && ids.includes(host.invites.get(host.pendingAction)!) ? host.homeCtx.getWebSockets().find((ws) => attached(ws).node === host.pendingNode) : undefined;
  if (asked) host.retireQuestion(asked, host.pendingConfirm!);
  for (const id of ids) for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).home === home && attached(ws).fed) host.pushToSocket(ws, JSON.stringify({ type: "feed", accepted: id }));
  return host.feedChanged(home);
}

/** An item left or changed outside a feed read, so the windows showing it are told. */
export function feedChanged(host: FeedHost, home: string | undefined): Promise<void> {
  const told = host.refeed(home, Date.now()).catch((error) => console.warn(JSON.stringify({ event: "feed_push_failed", ...feedFailure(error) })));
  host.homeCtx.waitUntil(told);
  return told;
}

/** Has the judge read the emails the rules couldn't settle, and sends the window its feed again once it has. */
export function judgeOpen(host: FeedHost, ws: WebSocket, open: OpenMail[], push: () => Promise<unknown>): void {
  const { install, home, timeZone = "America/Los_Angeles" } = attached(ws);
  if (host.homeEnv.MAIL_JUDGE !== "on" || !install || !open.length) return;
  const today = localDay(Date.now(), timeZone);
  const connected = host.feed.current();
  host.homeCtx.waitUntil(host.mailJudge.check(open, async (batch) => {
    const whole = await host.recentMail.whole(batch);
    const mails = whole.flatMap((mail, n) => mail && connected(batch[n].id) ? [{ mail, n }] : []);
    const client = keysClient(host.homeEnv, install, undefined, undefined, host.budget(home), undefined, { ...host.inLine(install, RANK.later), retry: false, ms: 20_000,
      dispatch: () => { if (!mails.every(({ n }) => connected(batch[n].id))) throw new Error("A mailbox was disconnected"); } });
    const answers = await judgeMail(client, mails.map(({ mail }) => mail), today);
    const judged: (Judged | undefined)[] = batch.map(() => undefined);
    for (const [at, { mail, n }] of mails.entries()) if (answers[at]) judged[n] = batch[n].cut ? { ...answers[at], said: triage(mail) } : answers[at];
    return judged;
  })
    .then(async (judged) => { if (judged && !host.wiped && ws.readyState < 2) await push(); })
    .catch((error) => console.warn(JSON.stringify({ event: "mail_judge_failed", error: error instanceof Error ? error.name : "error" }))));
}

/** The feed with his own replies as they are now: he may have saved one while it was put together. */
export function withSaved<T extends { items?: unknown[]; mail?: RecentMail[] }>(host: FeedHost, feed: T): T {
  const fresh = <R extends FeedItem>(row: R): R => {
    if (row.app !== "gmail") return row;
    const item = host.feed.item(row.id, true) ?? host.feed.listed(row.id);
    // Newer mail in its conversation has taken its place, so nothing says what he would be answering.
    if (!item) return { ...row, draft: undefined };
    const { draft, saved_reply } = host.feed.reply(item);
    return saved_reply || row.saved_reply ? { ...row, draft: saved_reply || row.reply_expected !== false ? draft : undefined, saved_reply } : row;
  };
  return { ...feed, ...(feed.items ? { items: (feed.items as FeedItem[]).map(fresh) } : {}), ...(feed.mail ? { mail: feed.mail.map((row) => row.can_reply && !row.answered ? fresh(row) : row) } : {}) };
}

/** Sends a window its whole feed again, with what it asked for last time. */
async function pushFeed(host: FeedHost, ws: WebSocket, since: number) {
  const { home, timeZone = "America/Los_Angeles", mailActions, bots, fed, updateInventory } = attached(ws);
  if (!fed) return;
  ws.serializeAttachment({ ...attached(ws), fed: { ...fed, at: Math.max(Date.now(), since + 1) } });
  const generation = host.updateGeneration;
  const { gmailCurrent, open = [], ...feed } = await host.feedNow(home, timeZone, undefined, false, mailActions === true, false, bots, fed.contacts, fed.mail);
  if (host.gmailUnlinks || gmailCurrent?.() === false || generation !== host.updateGeneration || updateInventory !== attached(ws).updateInventory) return;
  host.pushToSocket(ws, JSON.stringify({ type: "feed", ...host.withSaved(feed), updates_for: updateInventory }));
  if (!feed.reading) host.judgeOpen(ws, open, () => pushFeed(host, ws, Date.now()));
  return feed;
}

/** Drafts a reply or a nudge for each item that has none, in one model call, and keeps them; how many it drafted. */
export async function draftFeed(host: FeedHost, ws: WebSocket, items: Kept[], rank: Rank, explicit = false): Promise<number> {
  const gone = host.gone();
  const current = host.feed.current();
  const { install, home } = attached(ws);
  const wanted = items.filter((item) => {
    const expected = attached(ws).mailActions ? host.withMailReply(item).reply_expected : item.reply_expected === false ? false : undefined;
    return expected !== false && (expected !== null || explicit) && !host.feed.draft(item) && !host.feed.savedFor(item) && !host.drafting.has(item.id);
  }).slice(0, DRAFTS_AT_ONCE);
  // One he asks for while it waits as Remy's own work is now what he waits on.
  for (const { id } of items) {
    const going = host.drafting.get(id);
    if (going && rank < going.rank) going.rank = rank;
  }
  host.lines.get(install ?? host.homeEnv.KEYS_TOKEN)?.look();
  if (!wanted.length) return 0;
  const call = { rank };
  for (const item of wanted) host.drafting.set(item.id, call);
  try {
    const written = await drafts(keysClient(host.homeEnv, install, undefined, undefined, host.budget(home), undefined, { ...host.inLine(install, () => call.rank),
      dispatch: () => { if (!wanted.every(({ id }) => current(id))) throw new Error("An app was disconnected"); } }), host.homeEnv.MODEL, wanted);
    let kept = 0;
    for (const [i, draft] of written.entries()) if (draft && current(wanted[i].id)) {
      host.feed.keepDraft(wanted[i], draft);
      host.did(rows.drafted(wanted[i], explicit), { gone });
      kept++;
    }
    return kept;
  } finally {
    for (const item of wanted) host.drafting.delete(item.id);
  }
}

/** The feed for this home's connected apps, from each app's cached read where it's fresh. */
export async function feedNow(host: FeedHost, home: string | undefined, timeZone: string, kinds?: string[], reportFailure = false, mailActions = false, retry = false, bots = false, includeContacts = false, digest = false): Promise<{ items: unknown[]; mail?: RecentMail[]; mail_more?: true; open?: OpenMail[]; at: number; partial?: string[]; reading?: string[]; checks?: ReadCheck[]; updates?: string[]; updates_discarded?: true; gmailCurrent?: () => boolean; contacts?: ContactWork[]; names?: KnownName[]; waitingOn?: Followup[]; botRevision?: number }> {
  const { feedApps, run, gmail, gmailCurrent, outlook = [], google, calendarUnavailable } = await host.cloudReads(home, !kinds?.length || kinds.includes("invite")).catch((error) => {
    console.error(JSON.stringify({ event: "feed_inventory_failed", ...feedFailure(error) }));
    if (error instanceof Refusal || (error instanceof ComposioError && error.refusedRemy)) throw error;
    throw new Refusal("Couldn't check connected apps. Try again.");
  });
  if (!run) return { items: [], ...(digest ? { mail: [] } : {}), at: Date.now(), gmailCurrent, ...(bots ? { waitingOn: [], botRevision: host.bots.snapshot().revision } : {}), ...(includeContacts ? { contacts: [] } : {}) };
  const mailboxes = [...gmail, ...outlook].map((source) => ({ ...source, run: retrying(source.run, host.mailWaits) }));
  const recents = digest ? host.recentMail.get(mailboxes, host.feed.wait, retry, timeZone, () => host.feed.newMail(mailboxes)) : undefined;
  const { items, partial, failed, checks, contacts } = await host.feed.get(feedApps, run, kinds, timeZone, false, host.promiseReader(home), mailboxes, google?.writable ? google : undefined, retry, includeContacts).catch((error) => {
    console.error(JSON.stringify({ event: "feed_assembly_failed", ...feedFailure(error) }));
    throw new Refusal("Couldn't load the feed. Try again.");
  });
  const mail = await recents;
  let names: KnownName[] | undefined;
  const reading = partial.filter((app) => !failed.includes(app) || host.feed.isReading(app));
  for (const source of [...gmail, ...outlook]) {
    if (host.recentMail.failed(source) || (source.app === "gmail" && host.feed.mailFailed("gmail", source.key))) host.mailNews.forget(source);
  }
  if (mail) {
    for (const { key } of gmail) {
      const newest = mail.rows.find((row) => row.unread && row.matters && row.id.startsWith(`gmail:${key}:`));
      if (newest && host.feed.newerMail(key, newest.at)) mail.reading.push("gmail");
    }
    for (const app of new Set(mail.reading)) if (!reading.includes(app)) reading.push(app);
    for (const app of [...mail.reading, ...mail.failed]) if (!partial.includes(app)) partial.push(app);
    for (const source of mailboxes) {
      const missed = host.mailNews.trouble(source);
      if (!missed && !host.recentMail.failed(source)) continue;
      const app = source.app ?? "gmail";
      const key = await connectionKey(app, source.account);
      const check = checks.find((one) => one.slug === app && one.key === key);
      const good = Math.max(missed?.good ?? 0, host.recentMail.good(source) ?? 0, check?.last_success ?? 0);
      if (missed && !host.recentMail.failed(source) && good > missed.at) continue;
      if (!partial.includes(app)) partial.push(app);
      const failing: ReadCheck = { slug: app, key, status: "failed", checked_at: missed?.at ?? Date.now(), ...(good ? { last_success: good } : {}) };
      if (check) Object.assign(check, failing);
      else checks.push(failing);
    }
    const shown = new Set(items.map(({ id }) => id));
    const muted = new Set(host.feed.mutes().map(({ app, id }) => `${app}:${id}`));
    for (const row of mail.rows) {
      if (host.feed.hidden(row.id)) row.dealt = true;
      if (row.dealt || muted.has(`${row.app}:${row.from?.id}`)) row.matters = false;
      else if (shown.has(row.id) && !row.answered && row.reply_expected !== false) row.matters = true;
    }
    host.mailTaught.apply(mail.rows.filter((row) => !host.feed.hidden(row.id)));
    for (const row of mail.rows) {
      if (row.can_reply && !row.answered) Object.assign(row, host.feed.reply(row));
    }
    // A thread he answered or cleared leaves `contacts`, and its sent copy may carry only an address.
    if (contacts) names = contactWork(mail.rows.filter((row) => (row.answered || row.dealt) && row.can_reply && !muted.has(`${row.app}:${row.from?.id}`)), [])
      .flatMap(({ app, id, handle, name }) => name === handle ? [] : [{ app, id, handle, name }]);
  }
  if (calendarUnavailable) {
    partial.push("googlecalendar");
    failed.push("googlecalendar");
  }
  const shown = withJudgment(host, mailActions ? items.map((item) => mail ? host.withMailReply(item, null) : host.withMailReply(item)) : items, mail?.rows ?? []).filter((item) => !mailActions || item.reply_expected !== false);
  const answered = new Set(mail?.rows.flatMap((row) => row.answered ? [row.id] : []));
  const discarded = mailActions && gmailCurrent?.() === false;
  const updates = mailActions && !kinds?.length && !discarded ? host.mailUpdates(gmail, timeZone, partial).updates : [];
  if (reportFailure && !shown.length && !updates.length && failed.length) {
    const names = failed.map((app) => APP_NAMES[app] ?? CALENDAR_APPS[app]?.name ?? app).join(", ");
    throw new ReadFailure(new Refusal(`Couldn't check ${names}. Try again.`), checks);
  }
  const { tracking, revision } = host.bots.snapshot();
  const sources = [...gmail, ...outlook];
  if (tracking && !host.wiped && gmailCurrent?.() !== false) {
    const kept = items.flatMap(({ id, app }) => app === "gmail" || app === "outlook" ? host.feed.item(id, true) ?? [] : []);
    host.followups.observe({ enabled: true, sources, items: kept, mail: host.feed.newMail(sources) });
  }
  return { items: shown.filter((item) => item.kind !== "reply" || !answered.has(item.id)), ...(mail ? { mail: mail.rows, ...(mail.more ? { mail_more: true as const } : {}), open: mail.open } : {}), at: Date.now(), gmailCurrent, ...(discarded ? { updates_discarded: true as const } : {}), ...(updates.length ? { updates } : {}), ...(partial.length ? { partial } : {}), ...(reading.length ? { reading } : {}), ...(checks.length ? { checks } : {}),
    ...(contacts ? { contacts } : {}), ...(names?.length ? { names } : {}), ...(bots ? { waitingOn: tracking ? host.followups.list(sources) : [], botRevision: revision } : {}) };
}
