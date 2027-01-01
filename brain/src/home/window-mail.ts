import { createHash } from "node:crypto";
import { type ActivityItem, ComposioApps, ComposioError, connectionKey, UnconfirmedWrite, unknownOutcome } from "../apps.ts";
import { type Ask, type Calendar, type GoogleCalendarRoute, Refusal, type Undos } from "../calendar.ts";
import * as rows from "../did.ts";
import { REMY_FAULT } from "../failure.ts";
import {
  type Execute, type Feed, feedFailure, type FeedItem, type Kept, mailMessage, type Message, type Proof,
  replyRequest, rsvpRequest, SOURCES,
} from "../feed.ts";
import { reviewConversation } from "../gmail-conversation.ts";
import { cancelReply, prepareReply, type ReplyPermit, REVIEW_REPLY, takeReply, UPDATE_REPLY } from "../gmail-review.ts";
import { sha256 } from "../homes.ts";
import { RANK, type Rank } from "../line.ts";
import { OVER_ERROR } from "../mail-contract.ts";
import type { MailDesk } from "../mail-desk.ts";
import { approvalHashes, homeReplyText, resolveApproval } from "../mail-outbox.ts";
import { gmailLabels } from "../gmail-metadata.ts";
import { DisputedCopy, deliveryText, gmailId, type Held, messageAt, messageId as gmailMessageId, type Raw, unseen, unseenIn } from "../mail-read.ts";
import type { MailSource } from "../mail-source.ts";
import type { MailTaught } from "../mail-taught.ts";
import type { OpenMail, RecentMails } from "../recent-mail.ts";
import { type SavedReply, quotedDraft, staleReply, unchanged } from "../saved-replies.ts";
import { APP_NAMES, DRAFTS_AT_ONCE, GMAIL_GONE, REPLY_AGAIN_MS, SEND_TIMEOUT_MS, UNCONFIRMED_HIDE_MS } from "./constants.ts";
import { attached, within } from "./helpers.ts";
import type { InviteShown, PendingConfirm, SavedCleanup, SendApproval } from "./types.ts";
import type { WindowContext, WindowFeedResult, WindowInputMessage } from "./window-shared.ts";

type MailWindowMessage = Extract<
  WindowInputMessage,
  { type: "feed.get" | "feed.act" | "feed.draft" | "feed.find" | "feed.detail" | "feed.send" | "feed.review" | "feed.review.cancel" | "feed.submit" | "feed.mutes" | "feed.unmute" }
>;

interface WindowMailHost {
  readonly homeCtx: DurableObjectState;
  readonly feed: Feed;
  readonly calendar: Calendar;
  readonly undos: Undos;
  readonly mailTaught: MailTaught;
  readonly recentMail: RecentMails;
  sending: Set<string>;
  gmailInventory?: { read: number; keys: Set<string> };
  lookForMail(home: string | undefined, sent?: boolean): Promise<void>;
  pushToSocket(ws: WebSocket, frame: string): boolean;
  draftFeed(ws: WebSocket, items: Kept[], rank: Rank, explicit?: boolean): Promise<number>;
  judgeOpen(ws: WebSocket, open: OpenMail[], push: () => Promise<unknown>): void;
  mailChecked(home: string | undefined): void;
  lateFeed<T extends { reading?: string[] }>(ws: WebSocket, push: () => Promise<T>): Promise<T | undefined>;
  outlookMailEnabled(): boolean;
  apps(home: string | undefined, metered?: boolean, canDispatch?: (read?: boolean) => boolean, send?: SendApproval): Promise<ComposioApps | undefined>;
  mayApprove(ws: WebSocket): boolean;
  acceptShown(ws: WebSocket, home: string | undefined, item: Kept, shown: InviteShown, timeZone: string, live?: () => boolean): Promise<ActivityItem>;
  didChange(message: object, entry: rows.Row | undefined): void;
  inviteAnswered(home: string | undefined, answered: string | string[], hideMs?: number): Promise<void>;
  changed(ws: WebSocket, home: string | undefined, timeZone: string, item: ActivityItem | undefined, what: ("calendar" | "tasks")[]): Promise<void>;
  waiting(ws: WebSocket): boolean;
  inviteRoute(home: string | undefined, id: string, timeZone: string): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute; current: ReturnType<Calendar["inviteCheck"]> }>;
  ask(ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: PendingConfirm, run?: SavedCleanup["run"]): void;
  answer(ws: WebSocket, id: string, text: string, apps: string[], via?: "voice" | "typed"): Promise<unknown>;
  answerable(id: string): Kept | undefined;
  cloudReads(home: string | undefined, checkCalendar?: boolean): Promise<{ gmail: MailSource[] }>;
  scopedMail<T extends Kept>(item: T): T;
  outlookReader(home: string, id: string): Promise<{ run: Execute; allowed: () => boolean; verify: () => Promise<boolean> } | undefined>;
  withMailReply(item: FeedItem): FeedItem;
  gone(): ReadonlySet<string>;
  homeMailDesk(): Promise<MailDesk | undefined>;
  mailReplied(home: string | undefined, item: Kept, desk: MailDesk | undefined, text: string, used?: SavedReply, key?: string): Promise<void>;
  did(entry: rows.Row | undefined, by: rows.By): void;
  activity(ws: WebSocket, item: ActivityItem): void;
}

async function handleFeedGet(host: WindowMailHost, ctx: WindowContext, message: Extract<MailWindowMessage, { type: "feed.get" }>): Promise<void> {
  const { ws, send, home, feedForWindow, getOpenMail } = ctx;
  const contacts = attached(ws).kind === "mac" && message.contacts === true;
  const digest = attached(ws).kind === "mac" && message.mail === true && !message.kinds?.length;
  if (digest && !attached(ws).digest) ws.serializeAttachment({ ...attached(ws), digest });
  const whole = !message.kinds?.length;
  const fed = (at: number) => whole && ws.serializeAttachment({ ...attached(ws), fed: { at, contacts, mail: digest } });
  if (message.check === true) {
    fed(attached(ws).fed?.at ?? 0);
    await host.lookForMail(home);
    return send({ type: "ok", id: message.id });
  }
  const push = async () => {
    fed(Date.now());
    const feed = await feedForWindow(message.kinds, false, false, contacts, digest);
    host.pushToSocket(ws, JSON.stringify({ type: "feed", ...feed, updates_for: attached(ws).updateInventory }));
    return feed;
  };
  const draftWaiting = (feed: WindowFeedResult) => {
    const waiting = (feed.items as FeedItem[])
      .filter((item) => (item.kind === "waiting" || item.kind === "promised") && !item.draft && !feed.waitingOn?.some((caseRow) => caseRow.item === item.id))
      .map((item) => host.feed.item(item.id, true))
      .filter((item): item is Kept => Boolean(item && SOURCES[item.app]?.reply));
    if (!waiting.length) return;
    host.homeCtx.waitUntil(host.draftFeed(ws, waiting, RANK.later).then(async (drafted) => { if (drafted) await push(); })
      .catch((error) => console.error(JSON.stringify({ event: "feed_drafts_failed", error: error instanceof Error ? error.name : "error" }))));
  };
  const judgeOpen = () => host.judgeOpen(ws, getOpenMail(), push);
  fed(Date.now());
  const feed = await feedForWindow(message.kinds, true, message.retry === true, contacts, digest);
  send({ type: "feed", id: message.id, ...feed });
  if (message.retry === true && feed.partial?.some((app) => app === "gmail" || app === "outlook")) host.mailChecked(home);
  draftWaiting(feed);
  judgeOpen();
  if (feed.reading && whole) host.homeCtx.waitUntil(host.lateFeed(ws, push).then((late) => { if (late) { draftWaiting(late); judgeOpen(); } }));
  if (digest) host.homeCtx.waitUntil(host.lookForMail(home).catch((error) => console.warn(JSON.stringify({ event: "mail_news_failed", ...feedFailure(error) }))));
}

function inviteDigest(item: Kept): string {
  return createHash("sha256").update(JSON.stringify([item.title, item.due_at, item.end_at, !!item.all_day, item.series, item.from?.id])).digest("hex");
}

function feedInviteCurrent(feed: Feed, id: string, digest: string, current: () => boolean) {
  return () => {
    const latest = feed.item(id, true);
    return latest?.kind === "invite" && inviteDigest(latest) === digest && current();
  };
}

async function handleFeedAct(host: WindowMailHost, ctx: WindowContext, message: Extract<MailWindowMessage, { type: "feed.act" }>): Promise<void> {
  const { ws, send, home, timeZone, admission, feedForWindow } = ctx;
  const item = host.feed.item(String(message.item ?? ""), true) ?? host.feed.wasAnswering(String(message.item ?? ""));
  if (item?.app === "outlook" && !host.outlookMailEnabled()) throw new Refusal("Outlook mail is unavailable.");
  const apps = await host.apps(home);
  if (message.action === "done" || message.action === "snooze") {
    if (!item && String(message.item).startsWith("gmail:")) throw new Refusal("That item has gone; refresh the feed.");
    if (message.action === "snooze" && (typeof message.until !== "number" || !Number.isSafeInteger(message.until) || message.until <= Date.now())) {
      throw new Refusal("Choose a future time to snooze this item.");
    }
    host.feed.hide(String(message.item), message.action === "snooze" ? message.until : undefined);
    const done = item && item.kind !== "waiting" && item.kind !== "promised" && message.action === "done" && apps ? SOURCES[item.app]?.done : undefined;
    if (done && item && apps) {
      host.homeCtx.waitUntil(done((tool, args) => apps.execute(tool, args, undefined, item.gmailAccount), item)
        .catch((error) => console.error(JSON.stringify({ event: "feed_done_failed", app: item.app, error: error instanceof Error ? error.name : "error" }))));
    }
    return send({ type: "feed", id: message.id, ...(await feedForWindow()) });
  }
  if (message.action === "teach") {
    const listed = item ?? host.feed.listed(String(message.item ?? ""));
    if (!listed || (listed.app !== "gmail" && listed.app !== "outlook")) throw new Refusal("That email has gone; refresh the feed.");
    if (message.needs === null) {
      const until = host.mailTaught.undo(listed.id);
      if (until !== undefined && until > Date.now()) host.feed.hide(listed.id, until);
    } else if (typeof message.needs !== "boolean") throw new Refusal("Say whether that email needs you.");
    const account = listed.gmailAccount ?? listed.outlookAccount;
    const connection_key = listed.connection_key ?? (account && await connectionKey(listed.app, account));
    const taught = message.needs === null ? undefined : host.mailTaught.teach({ ...listed, connection_key }, message.needs, message.needs ? host.feed.unhide(listed.id) : undefined);
    return send({ type: "feed", id: message.id, ...(await feedForWindow()), ...(taught ? { taught } : {}) });
  }
  if (message.action === "mute") {
    if (!item) return send({ type: "error", id: message.id, error: "That item has gone; refresh the feed." });
    if (!host.feed.mute(item)) return send({ type: "error", id: message.id, error: "This one can't be muted." });
    host.mailTaught.forget(item.app, item.from?.id ?? "");
    return send({ type: "feed", id: message.id, ...(await feedForWindow()) });
  }
  if (message.action !== "reply" && message.action !== "rsvp") return send({ type: "error", id: message.id, error: "Unknown action." });
  if (!item) return send({ type: "error", id: message.id, error: "That item has gone; refresh the feed." });
  if (item.app === "outlook") throw new Refusal("Open the original email in Outlook to reply.");
  if (item.app === "gmail") {
    if (host.feed.unsent(item.id) || host.feed.legacyUnsent(item.id)) throw new Refusal("It may already have sent. Check Gmail before sending again.");
    throw new Refusal("Use the reply box on this email so it comes from the right Gmail account.");
  }
  if (item.app === "googlecalendar") {
    if (message.action !== "rsvp") throw new Refusal("That invitation can only be answered with an RSVP.");
    if (!host.mayApprove(ws)) throw new Refusal("device_key_required");
    if (message.shown && message.answer === "yes") {
      const accepted = await host.acceptShown(ws, home, item, message.shown, timeZone, admission?.live);
      const answer = { type: "event.rsvp", id: message.id, event: item.id, answer: message.answer ?? "yes" };
      host.didChange(message, accepted.verified ? rows.written(answer, accepted, host.undos.peek(accepted.id)) : { ...rows.notWritten(answer, true)!, id: accepted.id, about: rows.plain(item.title) });
      void host.inviteAnswered(home, item.id, accepted.verified ? undefined : UNCONFIRMED_HIDE_MS);
      send({ type: "feed", id: message.id, accepted: item.id, ...(accepted.verified ? {} : { unconfirmed: true }) });
      await host.changed(ws, home, timeZone, accepted, ["calendar"]);
      return;
    }
    if (host.waiting(ws)) throw new Refusal("Answer the open confirmation first.");
    const { apps: calApps, run, google, current } = await host.inviteRoute(home, item.id, timeZone);
    const ask = await host.calendar.rsvp(calApps, run, item.id, message.answer ?? "yes", timeZone, google, true, host.calendar.presses.get(message));
    if (ws.readyState >= 2) return;
    if (admission?.live() === false) throw new Refusal("Stopped before answering the invite.");
    if (host.waiting(ws)) throw new Refusal("Answer the open confirmation first.");
    const review = host.calendar.reviews.get(ask.action);
    if (!review || !current(item, timeZone)) throw new Refusal("Refresh the calendar first.");
    review.current = feedInviteCurrent(host.feed, item.id, inviteDigest(item), review.current);
    if (!review.current()) throw new Refusal("Refresh the calendar first.");
    host.ask(ws, ask);
    return send({ type: "feed", id: message.id, ...(await feedForWindow()) });
  }
  const request = message.action === "rsvp" ? rsvpRequest(item, message.answer ?? "yes") : replyRequest(item);
  await host.answer(ws, message.id, request, [], "typed");
  return send({ type: "feed", id: message.id, ...(await feedForWindow()) });
}

async function handleFeedDetail(host: WindowMailHost, ctx: WindowContext, message: Extract<MailWindowMessage, { type: "feed.detail" }>): Promise<void> {
  const { send, home, timeZone, mailActions } = ctx;
  const current = host.feed.current();
  const found = host.feed.item(String(message.item ?? ""), true) ?? host.feed.listed(String(message.item ?? "")) ?? host.feed.wasAnswering(String(message.item ?? ""));
  if (!found) return send({ type: "error", id: message.id, error: "That item has gone; refresh the feed." });
  if (found.app === "gmail" && !host.gmailInventory) await host.cloudReads(home, false);
  const item = host.scopedMail(found);
  const outlook = item.app === "outlook";
  let stillLinked: (() => boolean) | undefined;
  let run: Execute;
  if (outlook) {
    const reader = home && item.outlookAccount ? await host.outlookReader(home, item.outlookAccount) : undefined;
    if (!reader || !await reader.verify().catch(() => false)) throw new Refusal("That Outlook mailbox or link isn't connected. Refresh Inbox.");
    run = reader.run;
    stillLinked = reader.allowed;
  } else {
    const apps = await host.apps(home);
    if (!apps) return send({ type: "error", id: message.id, error: "Cloud apps aren't available." });
    const route = item.gmailAccount ? { app: item.app, id: item.gmailAccount } : undefined;
    if (item.app === "gmail") {
      if (!route) throw new Refusal("That Gmail card is out of date. Refresh Inbox and choose an email again.");
      const active = await apps.activeAccount(route).catch((error) => {
        console.warn(JSON.stringify({ event: "feed_detail_failed", app: item.app, stage: "account", ...feedFailure(error) }));
        throw error instanceof Refusal ? error : new Refusal("Couldn't check the Gmail connection. Try again.");
      });
      if (!active) {
        const key = await sha256(route.id);
        const known = host.gmailInventory?.keys.has(key);
        if (known) await host.cloudReads(home, false).catch((error) => console.warn(JSON.stringify({ event: "apps_check_failed", ...feedFailure(error) })));
        if (!known || host.gmailInventory?.keys.has(key)) host.feed.retireMailbox("gmail", key);
        console.log(JSON.stringify({ event: "feed_detail_unavailable", app: item.app, reason: "mailbox_not_active" }));
        throw new Refusal(GMAIL_GONE);
      }
      const mailbox = item.id.split(":")[1];
      stillLinked = () => !host.gmailInventory || host.gmailInventory.keys.has(mailbox);
    }
    run = async (tool, args) => {
      const result = await apps.execute(tool, args, undefined, item.gmailAccount);
      if (stillLinked?.() === false) throw new Refusal(GMAIL_GONE);
      return result;
    };
  }
  if (!current(item.id)) throw new Refusal("That item has gone; refresh the feed.");
  const detail = await host.feed.detail(item, run, timeZone, message.fresh === true).catch((error) => {
    console.warn(JSON.stringify({ event: "feed_detail_failed", app: item.app, stage: "read", ...feedFailure(error) }));
    throw error instanceof Refusal ? error : new Refusal(`Couldn't open this ${APP_NAMES[item.app] ?? "app"} item. Try again.`);
  });
  if (!current(item.id)) throw new Refusal("That item has gone; refresh the feed.");
  if (stillLinked?.() === false) throw new Refusal(outlook ? "That Outlook mailbox or link isn't connected. Refresh Inbox." : GMAIL_GONE);
  if (!current(item.id)) throw new Refusal("That item has gone; refresh the feed.");
  console.log(JSON.stringify({ event: "feed_detail_read", app: item.app }));
  const read = { ...detail, draft: undefined, saved_reply: undefined, ...host.feed.reply(item) };
  const shown = mailActions ? host.withMailReply(read) : read;
  return send({ type: "feed.detail", id: message.id, item: shown.saved_reply ? { ...shown, draft: shown.draft ?? "" } : shown });
}

type FeedReplyInput = {
  item: string;
  text: string;
  saved?: number;
  edited?: true;
  over?: number;
  key?: string;
  seen: string[];
  shows: boolean;
};

type FeedSendFailure = { item: string; error: string; maybe_sent?: true; newer?: { seen: string[]; messages: Message[] } };

async function homeApprovals(feed: Feed, desk: MailDesk | undefined, item: Kept, account: string | undefined, text: string) {
  const person = item.from?.handle ?? "", thread = item.ref?.thread ?? item.id;
  const hashes = await approvalHashes(item.gmailAccount, thread, person, text);
  const markers = () => feed.approvalMarkers(hashes);
  const find = (id?: string, at?: number) => desk && account
    ? desk.outbox.homeAttempt({ key: "", account, thread, to: [person], subject: "", text }, markers, id, at)
    : resolveApproval(text, markers, id, at);
  return { find, markers, hash: hashes[0] };
}

function sinceApproval(item: Kept, attempt?: { after: number }) {
  return attempt?.after ? { ...item, at: Math.max(item.at, attempt.after) } : item;
}

function hiddenOverlap(host: WindowMailHost, item: Kept, since: number, at: number, other?: string) {
  return at <= since && host.feed.hidden(item.id) && !(other && rows.recordedReplies(host.homeCtx.storage.sql, new Set([item.id]), other).some((row) => row.at <= since));
}

async function precheckFeedReply(
  host: WindowMailHost,
  apps: ComposioApps,
  desk: MailDesk | undefined,
  item: Kept,
  source: NonNullable<typeof SOURCES[string]>,
  run: Execute,
  reply: FeedReplyInput,
  approval: string | undefined,
  messageId: string,
  totalReplies: number,
  name: string,
  failed: FeedSendFailure[],
  answered: (proof: Proof, text: string, used: SavedReply | undefined, recorded?: boolean, done?: boolean, key?: string) => void,
): Promise<{ stop: true; refused: boolean; repeated?: true } | { stop: false; approvals?: Awaited<ReturnType<typeof homeApprovals>>; mailbox?: string; thread?: string; used?: ReturnType<Feed["savedFor"]> }> {
  const unsent = host.feed.unsent(item.id), before = host.feed.savedFor(item);
  const revision = desk?.mailboxRevision;
  let snapshot: Raw[] | undefined;
  const inspect = (all: Raw[]) => { snapshot = all; };
  const mailbox = item.app === "gmail" && item.gmailAccount ? await connectionKey("gmail", item.gmailAccount) : undefined;
  const approvals = approval ? await homeApprovals(host.feed, desk, item, mailbox, reply.text) : undefined;
  const replay = approvals?.find(approval);
  if (approval && !replay && (host.feed.unsent(`approval:${approval}`) || desk?.outbox.hasApproval(approval))) {
    failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again.`, maybe_sent: true });
    return { stop: true, refused: false };
  }
  const thread = item.ref?.thread;
  const earlier = replay ?? unsent ?? (host.feed.hidden(item.id) ? { text: reply.text, at: Date.now() - REPLY_AGAIN_MS } : undefined);
  if (earlier) {
    const earlierScope = unsent && approval && unsent.text !== reply.text ? await homeApprovals(host.feed, desk, item, mailbox, unsent.text) : approvals;
    const attempt = replay ?? (unsent ? earlierScope?.find(undefined, unsent.at) ?? earlierScope?.find() : undefined);
    const distinct = approval && !replay && attempt && deliveryText(earlier.text) !== deliveryText(reply.text);
    const prior = approval && unsent && rows.recordedReplies(host.homeCtx.storage.sql, new Set([item.id]), earlier.text);
    const overlap = prior && prior.some((row) => row.at <= earlier.at) && !unsent?.confirmed;
    const hidden = !!approval && !!unsent && host.feed.hidden(item.id);
    if ((overlap || hidden) && !replay && attempt && !distinct) {
      failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again.`, maybe_sent: true });
      return { stop: true, refused: false };
    }
    const scope = overlap ? { after: earlier.at + 1 } : attempt;
    const read = await within(source.sent!(run, sinceApproval(item, scope), earlier.text, earlier.at,
      (through, at, other) => (hidden && hiddenOverlap(host, item, earlier.at, at, other)) || !!attempt?.disputed(through), undefined, inspect), SEND_TIMEOUT_MS)
      .then((proof) => ({ proof }), (error) => distinct && error instanceof DisputedCopy ? { proof: undefined } : undefined);
    const found = unsent?.confirmed && unsent.at === earlier.at && unsent.text === earlier.text ? { proof: { verified: true } } : read;
    const conflict = replay && !replay.confirmed && unsent && deliveryText(unsent.text) !== deliveryText(replay.text);
    if (!found || ((replay || (distinct && hidden)) && !found.proof) || conflict || (found.proof && attempt?.disputed())) {
      failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again.`, maybe_sent: true });
      return { stop: true, refused: false };
    }
    if (found.proof) {
      const pending = unsent?.at === earlier.at && unsent.text === earlier.text;
      if (!pending && (replay?.confirmed || (approval && !unsent && !replay))) return { stop: true, refused: false, repeated: true };
      attempt?.confirm();
      const his = host.feed.savedFor(item);
      if (pending) host.feed.sure(item.id);
      answered(found.proof, earlier.text, pending && his?.tried === item.id && his.triedHere ? his : undefined, !unsent, earlier.text === reply.text, replay ? reply.key : undefined);
      if (earlier.text !== reply.text) {
        failed.push({ item: item.id, error: "The reply you sent before this one did go. Check the conversation before sending this too." });
        return { stop: true, refused: true };
      }
      return { stop: true, refused: false };
    }
    if (!approval) host.feed.sure(item.id);
  }
  if (approval && !unsent && !replay && (reply.saved !== undefined || !reply.key)) {
    const recorded = rows.recordedReplies(host.homeCtx.storage.sql, new Set([item.id]), reply.text);
    if (recorded.some((row) => reply.saved !== undefined || row.id === `${messageId}:${item.id}`)) {
      failed.push({ item: item.id, error: "It may already have sent. Check Gmail before sending again.", maybe_sent: true });
      return { stop: true, refused: false };
    }
  }
  let reviewed: SavedReply["reviewed"];
  const draftsForItem = (drafts: NonNullable<SavedReply["reviewed"]>[]) => {
    reviewed = drafts.length === 1 ? drafts[0] : undefined;
    return host.feed.hisDrafts(item, reply, drafts);
  };
  const seen = [...reply.seen, ...(item.ref?.message ? [item.ref.message] : [])];
  const his = { after: reply.seen.length ? "you opened this" : "this", at: item.sent_at ?? item.at, draft: before?.state === "native" || before?.state === "saved" };
  const incoming = () => snapshot && unseenIn(snapshot, seen, his, draftsForItem);
  const latest = () => item.app === "gmail" && thread
    ? unseen((tool, args, signal) => apps.execute(tool, args, signal, item.gmailAccount), thread, seen, undefined, his, draftsForItem)
    : undefined;
  const waiting = snapshot ? undefined : approvals?.find();
  const unshown = waiting ? undefined : await incoming() ?? await latest();
  const saved = host.feed.savedFor(item);
  const shown = saved && host.feed.reply(item).draft;
  const mine = reply.key && item.gmailAccount ? { mailbox: await sha256(item.gmailAccount), key: reply.key } : undefined;
  const outdated = () => {
    if (item.app === "gmail" && desk?.mailboxRevision !== revision) return "Check your mailbox before sending.";
    const opened = before?.revisions?.[0]?.id;
    if (snapshot && his.draft && (before?.state === "saved" || reply.over !== undefined || reply.saved !== undefined) && opened && !snapshot.some((raw) => gmailMessageId(raw) === opened && gmailLabels(raw).has("DRAFT") && !gmailLabels(raw).has("TRASH"))) return "Review your unsent reply in Mail before sending.";
    const over = mine && host.feed.saved.overAs(mine.mailbox, { key: mine.key, text: reply.text, thread }), now = host.feed.savedFor(item);
    if (now?.version !== before?.version || now?.revisions?.[0]?.id !== before?.revisions?.[0]?.id) return "Your reply changed in Mail. Check it, then send.";
    return over ? OVER_ERROR[over] : mailbox && staleReply(reply, now, now && host.feed.reply(item).draft, host.feed.draft(item), thread ? desk?.outbox.replying(mailbox, thread, item.at) : undefined, item.from?.handle);
  };
  const check = (unshown?: Held): { stop: true; refused: boolean } | undefined => {
    const stale = outdated();
    if (stale) {
      failed.push({ item: item.id, error: stale });
      return { stop: true, refused: true };
    }
    if (unshown) {
      if (unshown.drafts && reply.shows && (saved || reply.text !== host.feed.draft(item)?.trim())) host.feed.heldForDraft(item, unshown.drafts);
      if (unshown.drafts && unsent) {
        // Nothing went this time, but the one before it still may have.
        host.feed.unsure(item.id, unsent.text, unsent.at);
        if (before?.tried === item.id) host.feed.saved.tried(before.mailbox, before.thread, before.version, item.id, !!before.triedHere);
        failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again. ${unshown.why}.`, maybe_sent: true });
        return { stop: true, refused: reply.shows };
      }
      if (reply.shows && unshown.newer.length) host.feed.heldBack(item, Math.max(...unshown.newer.map(messageAt)));
      failed.push({ item: item.id, error: totalReplies > 1 ? `${unshown.why}, so that reply wasn't sent` : unshown.text, ...(unshown.newer.length ? { newer: { seen: unshown.seen, messages: unshown.newer.slice(-5).map((raw) => mailMessage(raw)) } } : {}) });
      return { stop: true, refused: reply.shows };
    }
  };
  const held = check(unshown);
  if (held) return held;
  const used = shown !== undefined || reply.over !== undefined ? saved : undefined;
  const tried = used?.tried ? host.feed.unsent(used.tried) : undefined;
  const unsure = approvals?.find() ?? waiting;
  const doubt = unsure ?? (used && tried && (unchanged(reply.text, tried.text) || (reply.over === undefined && used.triedHere)) ? tried : undefined);
  if (doubt) {
    const found = await within(source.sent!(run, { ...item, at: unsure?.after ?? 0 }, doubt.text, doubt.at, unsure?.disputed, [], inspect), SEND_TIMEOUT_MS).then((proof) => ({ proof }), () => undefined);
    if (!found || (found.proof && unsure?.disputed())) {
      failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again.`, maybe_sent: true });
      return { stop: true, refused: false };
    }
    if (found.proof) {
      unsure?.confirm();
      const original = tried?.at === doubt.at && tried.text === doubt.text ? used : undefined;
      if (original?.tried) host.feed.sure(original.tried);
      answered(found.proof, doubt.text, original?.triedHere && unchanged(original.copies[0], doubt.text) ? original : undefined, false, false);
      failed.push({ item: item.id, error: "The reply you sent before this one did go. Check the conversation before sending this too." });
      return { stop: true, refused: true };
    }
    const stopped = check(await incoming() ?? await latest());
    if (stopped) return stopped;
  }
  if (used?.draft && used.version === reply.saved && used.text === reply.text && reviewed && quotedDraft(reviewed.text, used.text)
    && !host.feed.saved.messageIn(used.draft)) used.reviewed = reviewed;
  return { stop: false, mailbox, thread, used, approvals };
}

async function sendSingleFeedReply(
  host: WindowMailHost,
  ctx: WindowContext,
  messageId: string,
  apps: ComposioApps,
  desk: MailDesk | undefined,
  gone: ReadonlySet<string>,
  reply: FeedReplyInput,
  totalReplies: number,
  sent: string[],
  failed: FeedSendFailure[],
  ticket?: string,
): Promise<boolean> {
  const { ws, home } = ctx;
  const item = host.answerable(reply.item);
  const source = item ? SOURCES[item.app] : undefined;
  if (!item || !source?.reply || !reply.text || host.sending.has(item.id)) {
    failed.push({ item: reply.item, error: !reply.text ? "The reply is empty." : item && host.sending.has(item.id) ? "That reply is already being sent." : "That item can't be answered here." });
    return false;
  }
  const name = APP_NAMES[item.app] ?? item.app;
  if (item.app === "gmail" && !ticket) {
    failed.push({ item: item.id, error: UPDATE_REPLY });
    return false;
  }
  if (host.feed.legacyUnsent(item.id)) {
    failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again.`, maybe_sent: true });
    return false;
  }
  const run: Execute = (tool, args) => apps.execute(tool, args, undefined, item.gmailAccount);
  const answered = (proof: Proof, text: string, used: SavedReply | undefined, recorded = false, done = true, key = went ? reply.key : undefined) => {
    if (went) host.feed.sure(item.id);
    if (done) {
      host.feed.hide(item.id);
      if (went) host.feed.hideWith(item, reply.seen);
      sent.push(item.id);
    }
    if (item.app === "gmail") host.homeCtx.waitUntil(host.mailReplied(home, item, desk, text, used, done ? key : undefined));
    if (recorded && attached(ws).did) return;
    if (!recorded) host.did(rows.replied(`${messageId}:${item.id}`, item, text, "done", proof.proof?.url), { gone });
    const quoted = text.replace(/\s+/g, " ");
    host.activity(ws, {
      id: `${messageId}:${item.id}`, at: Date.now(), app: item.app, undoable: false, afterYes: true,
      text: `Replied to ${item.from?.name ?? "them"}: "${quoted.length > 60 ? `${quoted.slice(0, 60)}…` : quoted}"`, ...proof,
    });
  };
  let work: Promise<Proof> | undefined;
  let started = 0;
  let settled: ((refused: boolean, unsure?: boolean) => void) | undefined;
  let went = false;
  const refused = false;
  let permit: ReplyPermit | undefined;
  host.sending.add(item.id);
  try {
    if (item.app === "gmail") permit = await takeReply(feedSession(host, ctx), homeReview(host, apps, item, reply), ticket!);
    const approval = item.app === "gmail" ? await sha256(JSON.stringify([item.id, reply.key ? "compose" : "request", reply.key ?? messageId])) : undefined;
    const checked = await precheckFeedReply(host, apps, desk, item, source, run, reply, approval, messageId, totalReplies, name, failed, answered);
    if (checked.stop) {
      if (checked.repeated) sent.push(item.id);
      return checked.refused;
    }
    const { mailbox, thread, used, approvals } = checked;
    const writer = permit ? await host.apps(home, true, permit.canDispatch) : apps;
    if (!writer) throw new Refusal(REVIEW_REPLY);
    await permit?.verify();
    started = Date.now();
    settled = mailbox && thread ? desk?.outbox.sendingFromHome(mailbox, thread, item.from?.handle ?? "", reply.text, used?.version, approval, approvals?.markers, started, used) : undefined;
    if (approval && approvals && !desk) {
      const marker = `approval:${approval}`;
      host.feed.unsure(marker, approvals.hash, started);
      const attempt = approvals.find(approval);
      attempt?.remember();
      settled = (refused, unsure) => {
        if (refused) host.feed.sure(marker);
        else if (!unsure) attempt?.confirm();
      };
    }
    work = source.reply((tool, args) => writer.execute(tool, args, undefined, item.gmailAccount), item, reply.text);
    let proof: Proof | undefined;
    try {
      proof = await within(work, SEND_TIMEOUT_MS);
      if (mailbox && !proof.verified) throw new UnconfirmedWrite();
    } catch (error) {
      if (!unknownOutcome(error) || !source.sent) throw error;
      if (permit && !permit.dispatched) throw new Refusal(REVIEW_REPLY);
      host.feed.unsure(item.id, reply.text, started);
      if (used) host.feed.saved.tried(used.mailbox, used.thread, used.version, item.id);
      const attempt = approvals?.find(approval);
      const prior = approval && rows.recordedReplies(host.homeCtx.storage.sql, new Set([item.id]), reply.text);
      const scope = prior && prior.some((row) => row.at <= started) ? { after: started + 1 } : attempt;
      const disputed = (through: number, at: number, other?: string) => (!!approval && hiddenOverlap(host, item, started, at, other)) || !!attempt?.disputed(through);
      proof = await within(source.sent(run, sinceApproval(item, scope), reply.text, started, disputed, [...reply.seen, ...(item.ref?.message ? [item.ref.message] : [])]), SEND_TIMEOUT_MS).catch(() => undefined);
      if (!proof || attempt?.disputed()) {
        console.error(JSON.stringify({ event: "feed_send_unsure", app: item.app, error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
        failed.push({ item: item.id, error: `${name} didn't say whether it sent. Check ${name} before sending again.`, maybe_sent: true });
        host.did(rows.replied(`${messageId}:${item.id}`, item, reply.text, "unconfirmed"), { gone });
        return refused;
      }
    }
    went = true;
    answered(proof, reply.text, used);
  } catch (error) {
    console.error(JSON.stringify({ event: "feed_send_failed", app: item.app, error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
    host.did(rows.replied(`${messageId}:${item.id}`, item, reply.text, "failed"), { gone });
    failed.push({ item: item.id, error: `That didn't send: ${error instanceof ComposioError ? error.refusedRemy ? REMY_FAULT : "the app refused it." : error instanceof Error ? error.message : "the app refused it."}` });
  } finally {
    const release = (wasRefused = false) => {
      permit?.release();
      host.sending.delete(item.id);
      settled?.(wasRefused, !went);
    };
    if (work && (!permit || permit.dispatched)) work.then((proof) => {
      try {
        if (!went && item.app === "gmail" && proof.verified) {
          went = true;
          host.feed.confirmedLate(item.id, reply.text, started);
        }
      } finally { release(); }
    }, (error) => release(!unknownOutcome(error)));
    else release(true);
  }
  return refused;
}

type FeedReview = Extract<MailWindowMessage, { type: "feed.review" }>;

function feedSession(host: WindowMailHost, { ws, home }: WindowContext) {
  const { conn } = attached(ws);
  return { home: host, socket: ws, live: () => ws.readyState === 1 && attached(ws).home === home && attached(ws).conn === conn && host.mayApprove(ws) };
}

function homeReview(host: WindowMailHost, apps: ComposioApps, item: Kept, reply: FeedReplyInput) {
  const account = item.gmailAccount, thread = item.ref?.thread, question = item.ref?.message, to = item.from?.handle;
  if (item.app !== "gmail" || !account || !thread || !question || !to || !reply.text) throw new Refusal(REVIEW_REPLY);
  const revision = () => {
    const current = host.answerable(item.id), saved = host.feed.savedFor(item);
    if (current?.gmailAccount !== account || current.ref?.thread !== thread || current.ref.message !== question || current.from?.handle !== to) throw new Refusal(REVIEW_REPLY);
    return [saved?.version, saved?.draft, saved?.text, saved?.state, host.feed.draft(item)];
  };
  const run: Execute = (tool, args) => apps.execute(tool, args, undefined, account);
  return { account, thread, body: ["home", reply] as const, plain: [to, reply.text], read: () => reviewConversation(run, thread, [to], revision, question) };
}

async function reviewFeedReply(host: WindowMailHost, ctx: WindowContext, message: FeedReview) {
  const reply = asReply(message.reply), item = host.answerable(reply.item), apps = await host.apps(ctx.home);
  if (!item) throw new Refusal("That item can't be answered here.");
  if (!apps) throw new Refusal(REVIEW_REPLY);
  const review = await prepareReply(feedSession(host, ctx), homeReview(host, apps, item, reply));
  ctx.send({ type: "feed.review", id: message.id, review });
}

function asReply(reply: FeedReview['reply']): FeedReplyInput {
  return {
    item: String(reply?.item ?? ""),
    text: homeReplyText(String(reply?.text ?? "")),
    saved: reply?.saved,
    edited: reply?.edited,
    over: reply?.over,
    key: typeof reply?.key === "string" && /^[\w-]{8,100}$/.test(reply.key) ? reply.key : undefined,
    seen: Array.isArray(reply?.seen) ? reply.seen.filter(gmailId) : [],
    shows: Array.isArray(reply?.seen),
  };
}

async function handleFeedSend(host: WindowMailHost, ctx: WindowContext, message: Extract<MailWindowMessage, { type: "feed.send" | "feed.submit" }>): Promise<void> {
  const { send, home, feedForWindow } = ctx;
  const batch = Array.isArray(message.replies) ? message.replies : [];
  if (batch.length > DRAFTS_AT_ONCE) throw new Refusal(`Send up to ${DRAFTS_AT_ONCE} replies at a time.`);
  if (!batch.length) throw new Refusal("Choose a reply to send.");
  const gone = host.gone();
  const apps = await host.apps(home);
  if (!apps) return send({ type: "error", id: message.id, error: "Cloud apps aren't available." });
  const replies = batch.map(asReply);
  const desk = await host.homeMailDesk();
  if (new Set(replies.map((reply) => reply.item)).size !== replies.length) throw new Refusal("Choose each reply only once.");
  const failed: FeedSendFailure[] = [];
  const sent: string[] = [];
  let refused = false;
  for (const [i, reply] of replies.entries()) {
    const ticket = message.type === "feed.submit" ? message.replies[i]?.ticket : undefined;
    if (await sendSingleFeedReply(host, ctx, message.id, apps, desk, gone, reply, replies.length, sent, failed, ticket)) refused = true;
  }
  console.log(JSON.stringify({ event: "feed_sent", sent: sent.length, failed: failed.length, unsure: failed.filter((failure) => failure.maybe_sent).length }));
  if (!sent.length && failed.length && !refused && !failed.some((failure) => failure.maybe_sent)) {
    return send({ type: "error", id: message.id, error: failed.some((one) => one.error === UPDATE_REPLY) ? UPDATE_REPLY : failed.length === 1 ? failed[0].error : "None of those replies were sent." });
  }
  return send({ type: "feed", id: message.id, ...(await feedForWindow().catch(() => ({}))), sent, ...(failed.length ? { failed } : {}) });
}

export async function handleMailWindow(host: WindowMailHost, ctx: WindowContext, message: MailWindowMessage): Promise<void> {
  const { ws, send, home, feedForWindow } = ctx;
  switch (message.type) {
    case "feed.get":
      return handleFeedGet(host, ctx, message);
    case "feed.act":
      return handleFeedAct(host, ctx, message);
    case "feed.draft": {
      const ids = Array.isArray(message.items) ? message.items : [];
      if (ids.length > DRAFTS_AT_ONCE) throw new Refusal(`Draft up to ${DRAFTS_AT_ONCE} replies at a time.`);
      const items = ids.map((id) => host.answerable(String(id)))
        .filter((item): item is Kept => Boolean(item && SOURCES[item.app]?.reply && (item.kind === "reply" || item.kind === "mention" || item.kind === "waiting" || item.kind === "promised")));
      // Home says when he pressed for a draft, and otherwise asks by itself. The iPhone only asks when he presses.
      const pressed = message.explicit === true || attached(ws).kind === "ios";
      await host.draftFeed(ws, items, pressed ? RANK.first : RANK.later, message.explicit === true);
      return send({ type: "feed", id: message.id, ...(await feedForWindow()) });
    }
    case "feed.find": {
      const query = String(message.query ?? "").trim().slice(0, 200);
      const { gmail } = await host.cloudReads(home, false);
      const { rows: found, failed } = query ? await host.recentMail.find(gmail, query) : { rows: [], failed: false };
      return send({ type: "feed.found", id: message.id, items: found, ...(failed ? { failed: true } : {}) });
    }
    case "feed.detail":
      return handleFeedDetail(host, ctx, message);
    case "feed.review":
      return reviewFeedReply(host, ctx, message);
    case "feed.review.cancel":
      cancelReply(feedSession(host, ctx), message.ticket);
      return send({ type: "ok", id: message.id });
    case "feed.submit":
    case "feed.send":
      return handleFeedSend(host, ctx, message);
    case "feed.mutes":
      return send({ type: "feed.mutes", id: message.id, senders: host.feed.mutes(), taught: host.mailTaught.senders() });
    case "feed.unmute":
      if (message.taught) host.mailTaught.forget(String(message.taught), String(message.sender ?? ""));
      else host.feed.unmute(String(message.app ?? ""), String(message.sender ?? ""));
      send({ type: "feed.mutes", id: message.id, senders: host.feed.mutes(), taught: host.mailTaught.senders() });
      return send({ type: "feed", id: message.id, ...(await feedForWindow()) });
  }
}
