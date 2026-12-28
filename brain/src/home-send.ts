import { type ActivityItem, type ComposioApps, ComposioError, connectionKey, UnconfirmedWrite, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import * as rows from "./did.ts";
import { REMY_FAULT } from "./failure.ts";
import { type Execute, type Feed, type Kept, mailMessage, type Message, type Proof, SOURCES } from "./feed.ts";
import { sha256 } from "./homes.ts";
import { OVER_ERROR } from "./mail-contract.ts";
import type { MailDesk } from "./mail-desk.ts";
import { DisputedSent, gmailId, messageAt, type Recheck, unseen } from "./mail-read.ts";
import { type Readbacks, type ReplySession, REVIEW_REPLY, UPDATE_REPLY } from "./reply-checks.ts";
import { type SavedReply, sameReceipt, staleReply } from "./saved-replies.ts";

export type CardSend = { type: "feed.send" | "feed.prepare" | "feed.commit"; id: string; permit?: string; replies: { item: string; text: string; route?: { account: string; thread: string; to: string; version: number | null }; retry?: true; /** The version of his own unsent reply this one is. */ saved?: number; /** He changed it on Home since. */ edited?: true; /** The one he saw and is sending something else over. */ over?: number; /** The emails of its conversation he has been shown. */ seen?: string[]; /** The message in Mail these words are, so it can't go from there too. */ key?: string }[] };

interface Host {
  limit: number;
  names: Record<string, string>;
  feed: Feed;
  sending: Set<string>;
  record: rows.DidLog;
  session: ReplySession;
  receipts(): boolean;
  wiped(): boolean;
  gone(): ReadonlySet<string>;
  answerable(id: string): Kept | undefined;
  apps(current?: (read?: boolean) => boolean): Promise<ComposioApps | undefined>;
  homeMailDesk(): Promise<MailDesk | undefined>;
  activity(item: ActivityItem): void;
  did(entry: rows.Row | undefined, by: rows.By): void;
  mailReplied(item: Kept, desk: MailDesk | undefined, text: string, used?: SavedReply, key?: string, picked?: boolean): void;
}

/** How long one feed send, or one check of whether it posted, may take before its outcome counts as unknown. */
const SEND_TIMEOUT_MS = 20_000;
function checkSentReply(work: Promise<Proof | undefined>) {
  return within(work, SEND_TIMEOUT_MS).then(
    (proof) => ({ proof, conflict: false }),
    (error) => error instanceof DisputedSent ? { proof: undefined, conflict: true } : undefined,
  );
}

/** How far back a second Send on an email he already answered looks for the same words before sending them again. */
const REPLY_AGAIN_MS = 60 * 60 * 1000;

/** `work`, or a TimeoutError once `ms` pass; the work itself keeps running. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("The app took too long."), { name: "TimeoutError" })), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function cardSend(message: CardSend, host: Host, send: (frame: Record<string, unknown>) => void, feedForWindow: () => Promise<object>) {
  if (message.type !== "feed.commit") return deliver(message, host, send, feedForWindow);
  const check = await host.session.take(message.permit, ["feed", message.replies]);
  try {
    return await deliver(message, host, send, feedForWindow, check.valid, check.writing, check.readbacks);
  } finally { check.finish(); }
}

async function checkedBatch(message: CardSend, host: Host, readbacks: Readbacks) {
  const batch = Array.isArray(message.replies) ? message.replies : [];
  if (batch.length > host.limit) throw new Refusal(`Send up to ${host.limit} replies at a time.`);
  if (!batch.length) throw new Refusal("Choose a reply to send.");
  if (new Set(batch.map((one) => String(one?.item ?? ""))).size !== batch.length) throw new Refusal("Choose each reply only once.");
  const scopes: string[] = [];
  const matches = new Map<string, () => boolean>();
  for (const reply of batch) {
    const id = String(reply?.item ?? "");
    if (!id.startsWith("gmail:")) continue;
    if (message.type === "feed.send") throw new Refusal(UPDATE_REPLY);
    const item = host.answerable(id);
    if (!item) continue;
    const route = reply.route;
    const current = () => {
      const now = host.answerable(id);
      return !!route && !!now && now.app === "gmail" && !!now.gmailAccount && now.gmailAccount === item.gmailAccount
        && now.ref?.message === item.ref?.message && !!route.thread && now.ref?.thread === route.thread
        && !!route.to && now.from?.handle === route.to && (host.feed.savedFor(now)?.version ?? null) === route.version;
    };
    if (!route || !item.gmailAccount || !current() || route.account !== await connectionKey("gmail", item.gmailAccount)) throw new Refusal(REVIEW_REPLY);
    if (message.type === "feed.prepare") {
      const pending = host.feed.unsent(id);
      if (pending && pending.text === reply.text) {
        const { app, kind, at, title, gmailAccount, gmailMulti, from, ref } = item;
        readbacks.set(id, { item: { id, app, kind, at, title, gmailAccount, gmailMulti, from, ref }, at: pending.at });
      }
    }
    scopes.push(route.account + ":" + route.thread);
    if (reply.key) scopes.push("key:" + reply.key);
    matches.set(id, current);
  }
  const replies = batch
    .map((reply) => ({ item: String(reply?.item ?? ""), text: String(reply?.text ?? "").trim(), retry: reply?.retry === true, saved: reply?.saved, edited: reply?.edited, over: reply?.over, key: typeof reply?.key === "string" && /^[\w-]{8,100}$/.test(reply.key) ? reply.key : undefined, seen: Array.isArray(reply?.seen) ? reply.seen.filter(gmailId) : [], /** An older Home can't show him what came since, and would lose his words with the card. */ shows: Array.isArray(reply?.seen) }));
  return { batch, matches, scopes, replies };
}

async function deliver(message: CardSend, host: Host, send: (frame: Record<string, unknown>) => void, feedForWindow: () => Promise<object>, liveReply?: () => boolean, writing?: () => void, readbacks: Readbacks = new Map()) {
  const { batch, matches, scopes, replies } = await checkedBatch(message, host, readbacks);
  if (message.type === "feed.prepare") {
    if (!scopes.length) throw new Refusal("That item can't be answered here.");
    const busy = batch.find(({ item }) => host.sending.has(item));
    if (busy) throw new Refusal("That reply is already being sent.");
    let permit: string;
    try { permit = host.session.prepare(scopes, ["feed", batch], readbacks); }
    catch (error) {
      if (!(error instanceof Refusal) || error.message !== "Your reply is already on its way.") throw error;
      return send({ type: "error", id: message.id, error: error.message, sent: [], failed: batch.map(({ item }) => ({ item, error: error.message })) });
    }
    return send({ type: "ok", id: message.id, permit });
  }
  const gone = host.gone();
  let stillShown: (() => boolean) | undefined;
  const apps = await host.apps(liveReply && ((read) => !!read || (liveReply() && (!stillShown || stillShown()))));
  if (!apps) return send({ type: "error", id: message.id, error: "Cloud apps aren't available." });
  const desk = await host.homeMailDesk();
  const failed: { item: string; error: string; maybe_sent?: true; newer?: { seen: string[]; messages: Message[] } }[] = [];
  const sent: string[] = [];
  let refused = false;
  for (const reply of replies) {
    const visible = host.answerable(reply.item);
    const priorCard = !visible && readbacks.get(reply.item);
    const checkOnly = priorCard && host.feed.unsent(reply.item)?.at === priorCard.at ? priorCard.item : undefined;
    const item = visible ?? checkOnly;
    stillShown = checkOnly ? () => false : matches.get(reply.item);
    if (item?.app === "gmail" && (!liveReply?.() || (!checkOnly && !stillShown?.()))) {
      failed.push({ item: reply.item, error: REVIEW_REPLY });
      continue;
    }
    const source = item ? SOURCES[item.app] : undefined;
    if (!item || !source?.reply || !reply.text || host.sending.has(item.id)) {
      failed.push({ item: reply.item, error: !reply.text ? "The reply is empty." : item && host.sending.has(item.id) ? "That reply is already being sent." : "That item can't be answered here." });
      continue;
    }
    const name = host.names[item.app] ?? item.app;
    const uncertain = () => failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again.`, maybe_sent: true });
    const earlierSent = () => {
      refused = true;
      failed.push({ item: item.id, error: "The reply you sent before this one did go. Check the conversation before sending this too." });
    };
    if (host.feed.legacyUnsent(item.id)) { uncertain(); continue; }
    const run: Execute = (tool, args) => apps.execute(tool, args, undefined, item.gmailAccount);
    const receipt: Recheck = {};
    let independent = false;
    const answered = (proof: Proof, text: string, used: SavedReply | undefined, recorded = false, done = true) => {
      if (!independent) host.feed.sure(item.id);
      if (done) {
        host.feed.hide(item.id);
        if (went) host.feed.hideWith(item, reply.seen);
        sent.push(item.id);
      }
      if (item.app === "gmail" && (went || used)) host.mailReplied(item, desk, text, used, went && done ? reply.key : undefined, went && reply.over === used?.version);
      if (recorded && host.receipts()) return;
      if (!recorded) host.did(rows.replied(`${message.id}:${item.id}`, item, text, "done", proof.proof?.url), { gone });
      const quoted = text.replace(/\s+/g, " ");
      host.activity({
        id: `${message.id}:${item.id}`, at: Date.now(), app: item.app, undoable: false, afterYes: true,
        text: `Replied to ${item.from?.name ?? "them"}: "${quoted.length > 60 ? `${quoted.slice(0, 60)}…` : quoted}"`, ...proof,
      });
    };
    let work: Promise<Proof> | undefined;
    let settled: ((refused: boolean, unsure?: boolean) => void) | undefined;
    let went = false;
    host.sending.add(item.id);
    try {
      const mailbox = item.app === "gmail" && item.gmailAccount ? await connectionKey("gmail", item.gmailAccount) : undefined;
      const thread = item.ref?.thread, to = item.from?.handle ?? "";
      const unsent = host.feed.unsent(item.id), before = host.feed.savedFor(item);
      const competing = !!mailbox && !!unsent && sameReceipt(unsent.text, reply.text);
      const press = rows.homePressAt(message.id);
      const composer = mailbox && reply.key ? await sha256(JSON.stringify([item.id, "composer", reply.key])) : undefined;
      const click = mailbox && (!composer || (reply.shows && press !== undefined)) ? await sha256(JSON.stringify([item.id, "press", message.id])) : undefined;
      const approval = composer && click ? composer.slice(0, 32) + click.slice(32) : composer ?? click;
      const sameComposer = (old: string) => !!composer && old.startsWith(composer.slice(0, 32));
      const spent = (old: string) => click ? old.endsWith(click.slice(32)) || old === composer : sameComposer(old);
      const approvals = competing ? unsent?.approvals : undefined;
      const mailRival = (text: string) => !!(mailbox && thread && desk?.outbox.rivals({ account: mailbox, thread, to: [to], text, subject: item.title }).length);
      const guarded = !!mailbox && (!reply.key || reply.shows || press !== undefined);
      const remember = (text: string, proof: Proof) => !host.wiped() && host.record.confirmReply(message.id, item, text, proof.proof?.url, gone);
      const prior = guarded && (host.record.priorReply(message.id, item.id, reply.text)
        || (!unsent && thread && desk?.outbox.sentFromHome(mailbox, thread, to, reply.text, item.at)));
      if (guarded && !prior && !unsent && press !== undefined && host.record.outsideHistory(press)) { uncertain(); continue; }
      const earlier = unsent ?? (prior || host.feed.hidden(item.id) ? { text: reply.text, at: Date.now() - REPLY_AGAIN_MS } : undefined);
      if (earlier) {
        const recheck = prior || (guarded && press !== undefined && (earlier.text !== reply.text || (!unsent && press < earlier.at)));
        if (guarded && !unsent) receipt.replay = true;
        const found = await checkSentReply(source.sent!(run, item, earlier.text, earlier.at, receipt));
        if (checkOnly && (!liveReply?.() || !found?.proof || unsent?.text !== reply.text || host.feed.unsent(item.id)?.at !== unsent.at)) { uncertain(); continue; }
        const replay = recheck || (competing && (!approvals || approvals.length >= 8 || !approval || approvals.some(spent)));
        const pending = mailbox && thread ? desk?.outbox.unsureFromHome(mailbox, thread, to, earlier.text) : undefined;
        const disputed = found?.conflict || unsent?.disputed || host.feed.unsent(item.id)?.disputed || mailRival(earlier.text) || pending?.disputed;
        independent = !!(disputed && !competing && reply.key && approval && unsent?.approvals?.length && !unsent.approvals.some(sameComposer) && !before?.tried && !host.feed.hidden(item.id));
        if (!found || (prior && unsent) || (!found.proof && replay) || (found.proof && receipt.replay && prior !== "same")
          || ((found.proof || found.conflict) && disputed && !independent)) {
          uncertain();
          continue;
        }
        if (found.proof && !independent) {
          if (receipt.replay) { sent.push(item.id); continue; }
          if (guarded && !remember(earlier.text, found.proof)) { uncertain(); continue; }
          if (guarded && unsent?.approvals?.length === 1 && pending?.at === unsent.at && pending.text === unsent.text) pending.settle(true);
          const his = checkOnly ? undefined : host.feed.savedFor(item);
          answered(found.proof, earlier.text, host.feed.saved.wasTried(item.id, his) ? his : undefined, !unsent || guarded, earlier.text === reply.text);
          if (earlier.text !== reply.text) earlierSent();
          continue;
        }
        if (mailbox && unsent && !reply.retry) { uncertain(); continue; }
        if (!competing && !independent) host.feed.sure(item.id);
      }
      if (checkOnly) { uncertain(); continue; }
      const review = (snapshot?: unknown) => item.app === "gmail" && thread ? unseen((tool, args, signal) =>
        snapshot && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && !args.page_token ? Promise.resolve(snapshot) : apps.execute(tool, args, signal, item.gmailAccount),
        thread, [...reply.seen, ...(item.ref?.message ? [item.ref.message] : [])], undefined,
        { after: reply.seen.length ? "you opened this" : "this", at: item.sent_at ?? item.at, replacing: !!before || reply.over !== undefined,
          ...(before?.state === "native" && reply.over === before.version && { nativeTo: item.from?.handle?.toLowerCase() ?? "" }) }, (drafts) => host.feed.hisDrafts(item, reply, drafts)) : undefined;
      const unshown = (receipt.page && await review(receipt.page)) || await review();
      const saved = host.feed.savedFor(item);
      const shown = saved && host.feed.reply(item).draft;
      const mine = reply.key && item.gmailAccount ? { mailbox: await sha256(item.gmailAccount), key: reply.key } : undefined;
      const outdated = () => {
        const over = mine && host.feed.saved.overAs(mine.mailbox, { key: mine.key, text: reply.text, thread }), now = host.feed.savedFor(item);
        if (now?.version !== before?.version || now?.tracked !== before?.tracked) return "Your reply changed in Mail. Check it, then send.";
        if (now?.state === "saved" && now.to && now.to !== item.from?.handle?.toLowerCase()) return "Your unsent reply has a different recipient. Review it in Mail first.";
        return over ? OVER_ERROR[over] : mailbox && staleReply(reply, now, now && host.feed.reply(item).draft, host.feed.draft(item), thread ? desk?.outbox.replying(mailbox, thread, item.at) : undefined);
      };
      const stale = outdated();
      if (stale) {
        refused = true;
        failed.push({ item: item.id, error: stale });
        continue;
      }
      if (unshown) {
        refused ||= reply.shows;
        if (unshown.drafts && reply.shows && (saved || reply.text !== host.feed.draft(item)?.trim())) host.feed.heldForDraft(item, unshown.drafts);
        if (unshown.drafts && unsent) {
          // Nothing went this time, but the one before it still may have.
          host.feed.unsure(item.id, unsent.text, unsent.at, unsent.disputed, unsent.approvals);
          if (before?.tried === item.id) host.feed.saved.tried(before.mailbox, before.thread, before.version, item.id);
          failed.push({ item: item.id, error: `It may already have sent. Check ${name} before sending again. ${unshown.why}.`, maybe_sent: true });
          continue;
        }
        if (reply.shows && unshown.newer.length) host.feed.heldBack(item, Math.max(...unshown.newer.map(messageAt)));
        failed.push({ item: item.id, error: replies.length > 1 ? `${unshown.why}, so that reply wasn't sent` : unshown.text, ...(unshown.newer.length ? { newer: { seen: unshown.seen, messages: unshown.newer.slice(-5).map((raw) => mailMessage(raw)) } } : {}) });
        continue;
      }
      const used = shown !== undefined || reply.over !== undefined ? before : undefined;
      const tried = used?.tried ? host.feed.unsent(used.tried) : undefined;
      const unsure = mailbox && thread ? desk?.outbox.unsureFromHome(mailbox, thread, to, reply.text) : undefined;
      const doubt = unsure ?? (used && tried && (sameReceipt(reply.text, tried.text) || (reply.over === undefined && used.version <= tried.at)) ? tried : undefined);
      if (doubt) {
        // Sent for an earlier email here, so it counts whatever has come in since.
        const follow: Recheck = {};
        const found = await checkSentReply(source.sent!(run, { ...item, at: 0 }, doubt.text, doubt.at, follow));
        if (!found || found.conflict || (found.proof && (doubt.disputed || mailRival(doubt.text)))) {
          uncertain();
          continue;
        }
        if (found.proof) unsure?.settle(true);
        if (used?.tried && used.tried !== item.id) host.feed.saved.sure(used.tried);
        if (found.proof) {
          if (!guarded) answered(found.proof, doubt.text, undefined, false, false);
          earlierSent();
          continue;
        }
        // He may have sent or changed it in Mail while Sent was read.
        const latest = await review(follow.page) || await review();
        const since = outdated() ?? latest?.text;
        if (since) {
          refused = true;
          failed.push({ item: item.id, error: since, ...(latest?.newer.length && { newer: { seen: latest.seen, messages: latest.newer.slice(-5).map((raw) => mailMessage(raw)) } }) });
          continue;
        }
      }
      if ((unsure || tried) && !reply.retry && (!doubt || doubt.at >= item.at)) { uncertain(); continue; }
      if (mailbox && (!liveReply?.() || !stillShown?.())) { refused = true; failed.push({ item: item.id, error: REVIEW_REPLY }); continue; }
      const started = Date.now();
      const disputed = competing || !!unsure || mailRival(reply.text);
      settled = mailbox && thread ? desk?.outbox.sendingFromHome(mailbox, thread, to, reply.text, used?.draft, item.title, disputed, started) : undefined;
      if (mailbox) writing?.();
      work = source.reply(run, item, reply.text);
      let proof: Proof | undefined;
      try {
        proof = await within(work, SEND_TIMEOUT_MS);
        if (mailbox && !proof.verified) throw new UnconfirmedWrite();
      } catch (error) {
        if (!unknownOutcome(error) || !source.sent) throw error;
        host.feed.unsure(item.id, reply.text, started, disputed, approval ? [...(approvals ?? []), approval] : undefined);
        if (used) host.feed.saved.tried(used.mailbox, used.thread, used.version, item.id, used);
        proof = disputed ? undefined : await within(source.sent(run, item, reply.text, started), SEND_TIMEOUT_MS).catch(() => undefined);
        if (guarded && proof && !remember(reply.text, proof)) proof = undefined;
        if (!proof) {
          console.error(JSON.stringify({ event: "feed_send_unsure", app: item.app, error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
          failed.push({ item: item.id, error: `${name} didn't say whether it sent. Check ${name} before sending again.`, maybe_sent: true });
          host.did(rows.replied(`${message.id}:${item.id}`, item, reply.text, "unconfirmed"), { gone });
          continue;
        }
      }
      went = true;
      answered(proof, reply.text, used);
    } catch (error) {
      console.error(JSON.stringify({ event: "feed_send_failed", app: item.app, error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
      host.did(rows.replied(`${message.id}:${item.id}`, item, reply.text, "failed"), { gone });
      failed.push({ item: item.id, error: `That didn't send: ${error instanceof ComposioError ? error.refusedRemy ? REMY_FAULT : "the app refused it." : error instanceof Error ? error.message : "the app refused it."}` });
    } finally {
      const release = (refused = false) => {
        host.sending.delete(item.id);
        settled?.(refused, !went);
      };
      if (work) work.then(() => release(), (error) => release(!unknownOutcome(error)));
      else release();
    }
  }
  console.log(JSON.stringify({ event: "feed_sent", sent: sent.length, failed: failed.length, unsure: failed.filter((failure) => failure.maybe_sent).length }));
  if (!sent.length && failed.length && !refused && !failed.some((failure) => failure.maybe_sent)) {
    return send({ type: "error", id: message.id, error: failed.length === 1 ? failed[0].error : "None of those replies were sent." });
  }
  return send({ type: "feed", id: message.id, ...(await feedForWindow().catch(() => ({}))), sent, ...(failed.length ? { failed } : {}) });
}
