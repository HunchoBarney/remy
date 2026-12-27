import type OpenAI from "openai";
import { type AccountRoute, ComposioError, connectionKey, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { recordedReplies } from "./did.ts";
import { sha256 } from "./homes.ts";
import { limitReply, transient } from "./keys.ts";
import { reviewConversation } from "./gmail-conversation.ts";
import { cancelReply, prepareReply, type ReplyPermit, REVIEW_REPLY, type Session, takeReply, UPDATE_REPLY } from "./gmail-review.ts";
import { type MailAnswer, type MailCompose, type MailFile, type MailOut, type MailRequest, type MailView, OVER_ERROR } from "./mail-contract.ts";
import { mailHelp, type MailStyle, mailStyle } from "./mail-help.ts";
import { editLabel } from "./mail-labels.ts";
import { MailOutbox } from "./mail-outbox.ts";
import type { Judged } from "./mail-judge.ts";
import { carries, deliveryText, draftFiles, draftMade, type Drafts, draftIds, gmailId, inFlightDraft, mailAccount, mailBody, mailFile, mailPage, type MailRun, mailThread, mailWords, messageAt, messageId, messageThrough, onlyEarlierSent, onlyTo, sameDraft, sameReplyDraft, sentEvidence, sentRows, sentWords, type Sorter, threadMessages, uniqueSent, unseen } from "./mail-read.ts";
import { changeOf, changeThread, composeOf, deliver, fileOf, saveDraft, sentCopy } from "./mail-send.ts";
import { type MailSent, mailSent, mailSort, sortedView } from "./mail-sort.ts";
import type { Sql } from "./memory.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { AGENT_DRAFT, isOver, type SavedReply, SavedReplies, unchanged } from "./saved-replies.ts";

const draftProof = async (mail: MailCompose, draft: string, message: string) => "draft:" + await sha256(JSON.stringify([mail.account, draft, message, mail.files?.map(({ key }) => key) ?? []]));

const FILES_GONE = "The draft with these files was sent or deleted. Add the files again.";
/** A mail read he's waiting on: longer than Gmail's slow days, shorter than his patience. */
const READ_MS = 20_000;
const RETRY_MS = 600;
/** How long Gmail may take to list a draft. */
const LISTED_MS = 30_000;
/** How long Remy gets to write or read one for him, and how long what it learned of his style is used. */
/** How long he waits for the mail help reads, and for each answer of its model. */
export const HELP_MS = 45_000;
const STYLE_MS = 30 * 24 * 60 * 60_000;
/** One record of every mailbox's style, so disconnecting Gmail deletes them all without knowing which there were. */
const STYLES = "mailStyles";
const HELPS = ["summary", "reply", "event", "task"];
/** Conversations one change covers, and how many Gmail is asked about at once. */
const CHANGES_MAX = 100;
const CHANGES_AT_ONCE = 5;
const LABEL_BUSY = "Wait for the other label change to finish.";
/** Messages he's writing that one answer covers. */
const WRITING_MAX = 200;
/** How long the list of connected mailboxes is trusted; a connect, a removal or a refusal drops it at once. */
const ROUTES_MS = 10 * 60_000;
export const MAIL_ROUTES = "mailRoutes";
/** How long what he has sent is trusted for telling answered mail; a message sent from here is read at once. */
const SENT_MS = 5 * 60_000;

export const MAIL_READS = ["mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file"] as const;
export type MailRead = Extract<MailRequest, { type: (typeof MAIL_READS)[number] }>;
/** Whether a message only looks. Everything else, and anything added later, needs a socket that proved its device key. */
export const mailLooks = (message: { type: string; check?: unknown }) => isMailRead(message) || (message.type === "mail.outbox" && message.check === undefined) || ["mail.outbox.item", "mail.help"].includes(message.type);
const isMailRead = (message: { type: string }): message is MailRead => (MAIL_READS as readonly string[]).includes(message.type);

interface Mailboxes {
  activeAccount?(route: AccountRoute, signal: AbortSignal, verifyOwner: boolean): Promise<boolean>;
  gmailLabelFields?(tool: string, signal: AbortSignal): Promise<string[]>;
  activeAccounts(signal?: AbortSignal): Promise<AccountRoute[]>;
  execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: AccountRoute): Promise<unknown>;
  upload(tool: string, file: { app: string; name: string; mime: string; md5: string }): Promise<{ key: string; url: string; headers?: Record<string, string> }>;
}
export interface MailHost {
  apps(canDispatch?: () => boolean): Promise<Mailboxes | undefined>;
  storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<unknown> };
  sql: Sql;
  /** Shows every open Home what's in the outbox. */
  push(items: MailOut[], ended?: MailOut): void;
  /** Wake the brain by \`due\`, even if it sleeps before then. */
  wake(due: number): void;
  /** A reply of his is now in Sent. */
  replied?(): void;
  /** A reply he hasn't sent was saved or thrown away. */
  saved?(): void;
  /** The reply he had begun here is over: its message in Mail and its Gmail draft go from every window. */
  over?(account: string, thread: string, its: Over): void;
  /** Work that goes on after its answer. */
  later?(work: Promise<unknown>): void;
  timeZone?(): Promise<string | undefined>;
  /** What the judge has said of a mailbox's messages, by Gmail's id. */
  judged?(account: string): Promise<(message: string) => Judged | undefined>;
  fetch?: typeof fetch;
  readMs?: number;
  recheckMs?: number;
}
/** The Gmail draft a reply was saved as and the message in Mail it was, as in mail.replied. */
export interface Over { draft?: string; key?: string }
/** The model Remy answers with, billed to whoever asked. */
export interface MailMind { client: OpenAI; model: string }
type Answer = (answer: MailAnswer | { type: "error"; id: string; error: string }) => void;
type Route = AccountRoute & { key: string };

/** Why a mail request failed, in a few words and never the app's own. */
export function mailFailure(error: unknown): string {
  if (error instanceof Refusal) return error.message;
  const limit = limitReply(error);
  if (limit) return limit;
  if (error instanceof ComposioError) {
    if (error.refusedRemy) return "Remy can't reach Gmail because of a problem on Remy's side";
    if (error.status === 401 || error.status === 403 || error.status === 409) return "Gmail signed Remy out";
    if (error.status === 429) return "Gmail is limiting requests";
    if (error.status >= 500 || error.status === 408) return "Gmail didn't answer";
    return "Gmail turned that down";
  }
  return transient(error) || (error instanceof Error && /^(?:TimeoutError|AbortError)$/.test(error.name)) ? "Gmail didn't answer" : "Gmail turned that down";
}

const waits = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const again = (error: unknown) => error instanceof ComposioError && [429, 502, 503, 504].includes(error.status);

function viewOf(view: unknown): MailView {
  const { label, query } = (view ?? {}) as MailView;
  if (label !== undefined && (typeof label !== "string" || !/^[\w-]{1,200}$/.test(label))) throw new Refusal("That label isn't there any more");
  if (query !== undefined && (typeof query !== "string" || query.length > 1000)) throw new Refusal("That search is too long");
  return { ...(label ? { label } : {}), ...(query?.trim() ? { query } : {}) };
}

/**
 * Gmail for the Mail view: every read goes to the mailbox it names and straight back to Home. It keeps which mailboxes
 * are connected and what he pressed Send on until Gmail has it, never what's in a mailbox.
 */
export class MailDesk {
  private routes?: Promise<Route[]>;
  private revision = 0;
  private readonly labelling = new Map<string, string | undefined>();
  private readonly changingLabels = new Set<{ account: string; label: string }>();
  /** The Gmail draft each message he's writing was last saved as, and whether with files, so saves of one message follow each other. */
  private readonly drafts = new Map<string, { saved: Promise<{ draft: string; opened?: string }>; files: boolean; account: string }>();
  /** Drafts being deleted, by mailbox: what he saves meanwhile goes in a new one. */
  private readonly retired = new Set<string>();
  /** Whom he has written to lately and when, by mailbox. Never stored. */
  private readonly sent = new Map<string, { at: number; read: Promise<MailSent | undefined> }>();
  /** What Remy is making from a conversation, by its mailbox. Removing that mailbox ends it, also while it waits for a place. */
  private readonly helping = new Map<AbortController, string>();
  readonly outbox: MailOutbox;
  private readonly replies: SavedReplies;

  constructor(private readonly host: MailHost) {
    this.replies = new SavedReplies(host.sql);
    this.outbox = new MailOutbox(host.sql, {
      deliver: (mail, permit) => this.deliver(mail, permit),
      evidence: async (account, id) => sentEvidence(this.reader(await this.route(account)), id),
      mailbox: async (account) => (await this.route(account)).id,
      homeQuestion: async (mail, since) => this.homeQuestion(await this.route(mail.account), mail, since),
      reviewedReply: async (mail, pressed) => {
        const scope = mail.seen ?? mail.shown;
        if (!mail.thread || !scope?.length) return true;
        const route = await this.route(mail.account), run = this.reader(route);
        const prefix = "gmail:" + await sha256(route.id) + ":";
        const prior = recordedReplies(host.sql, new Set(scope.map((id) => prefix + id)), mail.text);
        if (!prior.length) return true;
        const rows = await sentRows(run, { thread: mail.thread });
        const incoming = rows.filter((row) => !gmailLabels(row).has("DRAFT") && !gmailLabels(row).has("SENT"));
        const asked = Math.max(0, ...incoming.map(messageAt).filter((at) => at <= pressed));
        if (!asked || incoming.some((row) => !messageAt(row) || !messageId(row) || (messageAt(row) === asked && !scope.includes(messageId(row)!)))) return false;
        if (prior.some(({ item }) => !incoming.some((row) => prefix + messageId(row) === item && messageThrough(row) < asked))) return false;
        return onlyEarlierSent(rows.filter((row) => gmailLabels(row).has("SENT")), mail, 0, run, (raw) => messageThrough(raw) >= asked);
      },
      firstReply: async (mail) => {
        const route = await this.route(mail.account), run = this.reader(route);
        const rows = await sentRows(run, { thread: mail.thread! });
        const incoming = rows.filter((row) => !gmailLabels(row).has("DRAFT") && !gmailLabels(row).has("SENT"));
        if (incoming.length !== 1 || !messageId(incoming[0])) return false;
        const item = "gmail:" + await sha256(route.id) + ":" + messageId(incoming[0]);
        if (recordedReplies(host.sql, new Set([item]), mail.text).length) return false;
        return !await uniqueSent(rows.filter((row) => gmailLabels(row).has("SENT")), mail, 0, run);
      },
      draftHistory: async (mail) => this.replies.draftHistory(await sha256((await this.route(mail.account)).id), mail),
      held: async (mail) => {
        if (!mail.thread) return;
        const mailbox = await sha256((await this.route(mail.account)).id);
        const saved = this.replies.find(mailbox, mail.thread);
        if (!saved?.tried?.startsWith("gmail:" + mailbox + ":") || saved.to !== mail.to[0].toLowerCase()) return;
        const row = this.host.sql.exec("SELECT at, text FROM feed_unsure WHERE item = ?", saved.tried).toArray()[0];
        if (!row || deliveryText(String(row.text)) !== deliveryText(mail.text)) return;
        const same = saved.composer === mail.key && !!mail.draft && saved.draft === mail.draft
          && (mail.base === undefined || (saved.triedHere === true && mail.base === saved.version)) && deliveryText(saved.text) === deliveryText(mail.text);
        return { at: Number(row.at), same };
      },
      sent: async (mail, since, pressed, eligible) => {
        const route = await this.route(mail.account);
        return sentCopy(this.reader(route), mail, since, pressed, eligible, () => this.homeQuestion(route, mail, since));
      },
      gone: async (mail) => {
        const { account, thread = "" } = mail;
        const route = await this.route(account).catch(() => undefined);
        const mailbox = route && await sha256(route.id);
        const reply = thread && !mail.forward;
        const over = mailbox && reply ? this.replies.sent(mailbox, thread, mail) : undefined;
        if (reply) this.host.replied?.();
        const draft = this.draftOf(mail);
        if (over) return this.later(draft.then(async (id) => {
          if (id && mail.draft_files) this.replies.deleted(id);
          await this.end(account, thread, over);
        }));
        const id = await draft;
        const his = mailbox && reply ? this.replies.find(mailbox, thread) : undefined;
        if (!await this.dropDraft(mail, id, his) || !mailbox) return;
        this.replies.went(mailbox, mail, id!);
        this.host.over?.(account, thread, { draft: id });
      },
      unclear: unknownOutcome,
      reason: mailFailure,
      changed: (ended) => { const items = this.outbox.items(); host.push(items, items.find((item) => item.key === ended)); },
      wake: (due) => host.wake(due),
    }, undefined, host.recheckMs);
  }

  private async homeQuestion(route: Route, mail: MailCompose, since: number) {
    const { sql } = this.host;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'feed_unsure'").toArray().length) return;
    const prefix = "gmail:" + await sha256(route.id) + ":";
    const rows = sql.exec(`SELECT item FROM feed_unsure WHERE item GLOB ? AND at = ?
      AND replace(text, char(13) || char(10), char(10)) = ? LIMIT 2`, prefix + "*", since, deliveryText(mail.text)).toArray();
    if (rows.length === 1) return String(rows[0].item).slice(prefix.length).replace(/:confirmed$/, "");
  }

  /** Gmail was disconnected, or one mailbox of it was: forget which there are, and send nothing more from it. */
  async removed(key?: string): Promise<void> {
    const kept = await this.host.storage.get<{ routes: Route[] }>(MAIL_ROUTES);
    for (const [gone, account] of this.helping) if (!key || key === account) gone.abort(new Refusal("That mailbox isn't connected"));
    const accounts = key ? [key] : new Set([...(kept?.routes ?? []), ...this.outbox.items().map((item) => ({ key: item.account }))].map((one) => one.key));
    await this.forget();
    for (const account of accounts) this.outbox.drop(account);
    if (!key) this.outbox.dropFromHome();
    const { [key ?? ""]: _, ...others } = await this.styles();
    if (key && Object.keys(others).length) await this.host.storage.put(STYLES, others);
    else await this.host.storage.delete(STYLES);
  }

  /** A mailbox was connected, removed or refused: ask again which there are, and hold back answers already on their way from one that's gone. */
  async forget(): Promise<void> {
    this.revision++;
    this.routes = undefined;
    this.sent.clear();
    await this.host.storage.delete(MAIL_ROUTES);
  }

  private accounts(): Promise<Route[]> {
    if (this.routes) return this.routes;
    const revision = this.revision;
    const reading = (async () => {
      const kept = await this.host.storage.get<{ at: number; routes: Route[] }>(MAIL_ROUTES);
      if (kept?.routes.length && Date.now() - kept.at < ROUTES_MS) return kept.routes;
      const apps = await this.host.apps();
      const active = apps ? (await apps.activeAccounts(AbortSignal.timeout(this.host.readMs ?? READ_MS))).filter(({ app }) => app === "gmail") : [];
      const routes = await Promise.all(active.map(async ({ app, id }) => ({ app, id, key: await connectionKey(app, id) })));
      if (revision === this.revision && routes.length) await this.host.storage.put(MAIL_ROUTES, { at: Date.now(), routes });
      return routes;
    })().finally(() => { if (this.routes === reading) this.routes = undefined; });
    return this.routes = reading;
  }

  private async route(key: unknown): Promise<Route> {
    const found = (await this.accounts()).find((route) => route.key === key);
    if (!found) throw new Refusal("That mailbox isn't connected");
    return found;
  }

  /** A mailbox's reads, tried once more when Gmail was only busy; nothing it says is used once the mailbox is gone. */
  private reader(route: Route, writing?: () => boolean): MailRun {
    const revision = this.revision;
    return async (tool, args, signal) => {
      const apps = await this.host.apps();
      if (!apps) throw new Refusal("Cloud apps aren't available");
      const deadline = AbortSignal.timeout(this.host.readMs ?? READ_MS);
      const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const read = () => apps.execute(tool, args, abort, { app: route.app, id: route.id });
      if (writing && (!writing() || revision !== this.revision)) throw new Refusal("That mailbox changed. Reopen Labels.");
      const data = await (writing ? read() : read().catch(async (error) => {
        if (!again(error)) throw error;
        await waits(RETRY_MS);
        return read();
      }));
      if (revision !== this.revision) await this.route(route.key);
      return data;
    };
  }

  private async reviewedDraft(read: MailRun, draft: string, opened?: string) {
    const current = opened ? await mailBody(read, opened).catch(() => undefined) : undefined;
    if (!opened || current?.draft === undefined || current.clipped || current.labels.includes("TRASH") || (await draftIds(read)).get(opened) !== draft) throw new Refusal("Open the draft again to check it.");
    return current;
  }

  /** One write to a mailbox, never tried again here: whoever asked decides what an unclear answer means. */
  private writer(route: Route, agent = false, composing?: MailCompose, permit?: ReplyPermit): MailRun {
    return async (tool, args) => {
      const apps = await this.host.apps(permit?.canDispatch);
      if (!apps) throw new Refusal("Cloud apps aren't available");
      const update = composing && tool === "GMAIL_UPDATE_DRAFT" && typeof args.draft_id === "string" ? args.draft_id : undefined;
      const read = this.reader(route);
      const files = update && composing?.draft_files ? await draftFiles(read, update, composing.opened) : undefined;
      if (update && composing) {
        if (!composing.draft_files) await this.reviewedDraft(read, update, composing.opened);
        else if (!files) throw new Refusal("This draft changed. Open it again to check it.");
      }
      if (tool === "GMAIL_SEND_EMAIL" && composing?.draft && composing.opened) await this.reviewedDraft(read, composing.draft, composing.opened);
      if (tool === "GMAIL_SEND_DRAFT" && composing?.draft_files && !permit) {
        if (!composing.opened || !composing.draft || args.draft_id !== composing.draft || (await draftIds(read)).get(composing.opened) !== composing.draft) throw new Refusal("Open the draft to check its files again.");
        this.outbox.sendingDraft(composing);
      }
      const kept = await permit?.verify();
      if (tool === "GMAIL_SEND_DRAFT" && permit) {
        if (!kept || !composing?.draft_files || composing.draft !== args.draft_id) throw new Refusal(REVIEW_REPLY);
        Object.defineProperty(composing, inFlightDraft, { value: kept });
      }
      const data = await apps.execute(tool, args, undefined, { app: route.app, id: route.id });
      const made = tool === "GMAIL_CREATE_EMAIL_DRAFT" || tool === "GMAIL_UPDATE_DRAFT" ? draftMade(data) : undefined;
      if (composing && (update || tool === "GMAIL_CREATE_EMAIL_DRAFT")) {
        if (files && (!made || made.draft !== update || await draftFiles(read, made.draft, made.message) !== files)) throw new Refusal("Open the draft to check its files again.");
        composing.opened = made?.message;
      }
      if (made) {
        const revision = composing ? await draftProof(composing, made.draft, made.message) : made.message;
        this.replies.made(made.draft, revision, agent ? "agent" : "saved");
      }
      return data;
    };
  }

  /** The connected mailboxes for an agent's tool (tools/gmail.ts), always in the same order. */
  async mailboxes(): Promise<{ key: string; read: MailRun; write: MailRun }[]> {
    return (await this.accounts()).map((route) => ({ key: route.key, read: this.reader(route), write: this.writer(route) }));
  }

  /** Sorts a mailbox's conversations by what they ask of him. A sent mail that couldn't be read leaves that unsaid. */
  private async sorter(route: Route, whole = false): Promise<Sorter> {
    const kept = this.sent.get(route.key);
    const fresh = whole || (kept && Date.now() - kept.at < SENT_MS) ? kept : { at: Date.now(), read: mailSent(this.reader(route), Date.now()).catch(() => undefined) };
    if (fresh) this.sent.set(route.key, fresh);
    const [sent, judged, timeZone] = await Promise.all([fresh?.read, this.host.judged?.(route.id), this.host.timeZone?.()]);
    if (!sent && this.sent.get(route.key) === fresh) this.sent.delete(route.key);
    return (messages) => mailSort(messages, { sent, judged, timeZone }, whole);
  }

  private readonly sessions = new WeakMap<MailRequest, Session>();

  reviewSession(message: MailRequest, session: Session) {
    this.sessions.set(message, session);
  }

  private async deliver(mail: MailCompose, permit?: ReplyPermit) {
    const route = await this.route(mail.account), timeZone = await this.host.timeZone?.();
    const { thread, seen, shown } = mail;
    if (mail.draft_files && await this.rewritten(route, mail)) throw new Refusal("You changed this draft somewhere else. Open it again to check it, then send");
    if (thread && seen) {
      const mailbox = await sha256(route.id);
      const unsent = await unseen(this.reader(route), thread, seen, undefined, undefined, (drafts) => this.replies.his(mailbox, thread, drafts));
      if (unsent) throw new Refusal(unsent.text);
    } else if (thread && shown) {
      const unsent = await unseen(this.reader(route), thread, shown, undefined, { after: "you opened this" });
      if (unsent) throw new Refusal(unsent.why);
    }
    const write = this.writer(route, false, !mail.thread || (permit && mail.draft_files) ? mail : undefined, permit);
    return deliver(write, mail, timeZone, !!permit).finally(() => this.sent.delete(mail.account));
  }

  private later(work: Promise<unknown>): void | Promise<void> {
    if (this.host.later) this.host.later(work);
    else return work.then(() => {}, () => {});
  }

  /** The Gmail draft a message was saved as, also by a save still under way. */
  private async draftOf(mail: MailCompose): Promise<string | undefined> {
    const saved = this.drafts.get(mail.key);
    this.drafts.delete(mail.key);
    return saved?.account === mail.account ? await saved.saved.then((one) => one.draft, () => mail.draft) : mail.draft;
  }

  private async dropDraft(mail: MailCompose, draft: string | undefined, his?: SavedReply): Promise<boolean> {
    if (!draft || mail.draft_files) return Boolean(draft);
    if (his && (his.state === "native" || his.draft === draft)) return false;
    try {
      const route = await this.route(mail.account);
      if (!mail.thread || mail.forward) {
        const proof = this.replies.messageIn(draft);
        if (!mail.opened || proof !== await draftProof(mail, draft, mail.opened) || !await sameDraft(this.reader(route), draft, mail)) return false;
        if (this.replies.messageIn(draft) !== proof) return false;
      } else if (mail.draft !== draft || mail.to.length !== 1 || mail.cc?.length || mail.bcc?.length || mail.files?.length
        || !await this.unchangedReply(route, mail.thread, draft, mail.to[0], mail.text)) return false;
      await this.deleteDraft(route, draft);
      return true;
    } catch (error) {
      await this.failed("mail.draft.discard", error);
      return false;
    }
  }

  private async unchangedReply(route: Route, thread: string, draft: string, to: string | null, text: string, reviewed?: SavedReply["reviewed"]) {
    const saved = this.replies.messageIn(draft);
    const id = saved ?? reviewed?.id;
    if (!gmailId(id)) return false;
    const mailbox = await sha256(route.id);
    return await sameReplyDraft(this.reader(route), thread, draft, id, to, reviewed?.text ?? text)
      && this.replies.messageIn(draft) === saved && !this.replies.threadOf(mailbox, draft);
  }

  /** What a draft in a conversation says in Gmail now, when Gmail lists it. */
  private async says(route: Route, thread: string, draft: string): Promise<string | undefined> {
    const run = this.reader(route);
    const [messages, ids] = await Promise.all([threadMessages(run, thread), draftIds(run)]);
    const raw = messages.find((one) => ids.get(messageId(one) ?? "") === draft);
    return raw && String(raw.messageText ?? raw.preview?.body ?? "");
  }

  /** The words of a draft nothing is kept of here. */
  private async wordsIn(route: Route, draft: string): Promise<string | undefined> {
    const run = this.reader(route);
    const message = [...await draftIds(run)].find(([, id]) => id === draft)?.[0];
    return message && (await mailBody(run, message)).text;
  }

  /** Whether the draft this is about to be saved over and sent as has words he wrote somewhere else since. */
  private async rewritten(route: Route, { thread, draft, base, text }: MailCompose): Promise<boolean> {
    const row = thread ? this.replies.find(await sha256(route.id), thread) : undefined;
    if (!row || !draft || (row.state !== "native" && row.draft !== draft) || row.copies.some((copy) => unchanged(copy, text))) return false;
    if (base !== undefined && base !== row.version) return true;
    const now = row.draft ? await this.says(route, thread!, draft).catch(() => undefined) : undefined;
    return now !== undefined && ![text, ...row.copies].some((copy) => unchanged(now, copy));
  }

  private saveDraft(run: MailRun, mail: MailCompose, standaloneAccount?: string): Promise<string> {
    const files = Boolean(mail.files?.length || mail.draft_files);
    const kept = this.drafts.get(mail.key);
    // Gmail keeps a draft's files when it's saved without any, so once he has removed them all Mail asks for a new one.
    const earlier = kept?.account === mail.account && !(kept.files && !files && !mail.draft) ? kept.saved : undefined;
    const saving = (async () => {
      const prior = await earlier?.catch(() => undefined);
      if (standaloneAccount !== undefined) {
        const over = this.replies.overAs(await sha256(standaloneAccount), mail);
        if (over) throw new Refusal(OVER_ERROR[over]);
      }
      if (!mail.thread && !mail.draft && prior?.opened) mail.opened = prior.opened;
      const target = mail.thread ? prior?.draft ?? mail.draft : mail.opened ? mail.draft ?? prior?.draft : undefined;
      const draft = target && this.free(mail, target);
      if (mail.draft_files && !draft) throw new Refusal(FILES_GONE);
      const id = await saveDraft(run, { ...mail, draft }).catch((error) => {
        if (!draft || !(error instanceof ComposioError) || error.status !== 404) throw error;
        if (mail.draft_files) throw new Refusal(FILES_GONE);
        return saveDraft(run, { ...mail, draft: undefined });
      });
      return { draft: id, opened: mail.opened };
    })();
    this.drafts.set(mail.key, { saved: saving, files, account: mail.account });
    if (this.drafts.size > 50) this.drafts.delete(this.drafts.keys().next().value!);
    return saving.then(({ draft }) => draft);
  }

  /** The draft to save this message in, or none when that one is going: with another message he sent, or deleted. */
  private free(mail: MailCompose, draft = mail.draft): string | undefined {
    return draft && !this.replies.ended(draft) && !this.retired.has(`${mail.account}:${draft}`) && !this.outbox.claims(mail.account, draft, mail.key) ? draft : undefined;
  }

  /** A saved reply in this conversation is over: its Gmail draft goes, and every Mail hears. */
  private async end(account: string, thread: string, over: SavedReply): Promise<void> {
    const gone = await this.over(account, thread, over);
    this.host.over?.(account, thread, gone);
  }

  /** Deletes the Gmail draft of a reply that is over. Answers with what Mail has to let go of. */
  async over(account: string, thread: string, over: SavedReply): Promise<Over> {
    const kept = await this.bury(account, thread, undefined, over);
    const why = over.draft && kept.get(over.draft);
    return { ...(over.draft && !why ? { draft: over.draft } : {}), ...(over.composer && !over.composer.startsWith(AGENT_DRAFT) && why !== "filed" ? { key: over.composer } : {}) };
  }

  /** A reply went from Chat, not through Mail. What he had saved with the same words, or an agent had for him, is over. */
  async sentElsewhere(account: string | undefined, { thread, draft, text, to }: { thread?: string; draft?: string; text?: string; to?: string }): Promise<void> {
    const routes = await this.accounts();
    const route = account ? routes.find(({ id }) => id === account) : routes.length === 1 ? routes[0] : undefined;
    if (!route) return;
    const mailbox = await sha256(route.id);
    const its = thread ?? (draft && this.replies.threadOf(mailbox, draft));
    const over = its && this.replies.sent(mailbox, its, { text: text ?? this.replies.find(mailbox, its)?.copies[0] ?? "", draft, ...(to ? { to: [to] } : {}) });
    if (over) await this.end(route.key, its, over);
  }

  /** Deletes the Gmail drafts of the replies here that are over, but none he has changed or put files in since: answers which those are. */
  private async bury(account: string, thread: string, replaced?: SavedReply, over?: SavedReply): Promise<Map<string, "changed" | "filed">> {
    const kept = new Map<string, "changed" | "filed">();
    const retired: string[] = [];
    try {
      const route = await this.route(account), mailbox = await sha256(route.id), run = this.reader(route);
      for (const { draft } of this.replies.over(mailbox, thread)) if (draft) retired.push(`${account}:${draft}`);
      for (const key of retired) this.retired.add(key);
      for (let i = 0; i < 2 && this.replies.over(mailbox, thread).length; i++) {
        // Gmail can take a moment to list one he has just saved.
        if (i) await waits(this.host.recheckMs ?? 3000);
        const [messages, ids] = await Promise.all([threadMessages(run, thread), draftIds(run)]);
        const his = this.replies.find(mailbox, thread)?.draft;
        const drafts = messages.flatMap((raw) => {
          const id = gmailLabels(raw).has("DRAFT") ? ids.get(messageId(raw) ?? "") : undefined;
          return id && id !== his ? [{ id, raw, text: raw.messageText ?? raw.preview?.body }] : [];
        });
        for (const one of this.replies.over(mailbox, thread)) {
          const its = drafts.filter(({ id, text }) => one.draft ? id === one.draft : isOver(one, id, text));
          let how: "gone" | "changed" | "filed" = "gone";
          for (const { id, raw, text } of its) {
            const same = one.copies.some((copy) => unchanged(text, copy)) && (!one.to || onlyTo(raw, one.to));
            const reviewed = over?.draft === id && over.copies[0] === one.copies[0] && !this.replies.messageIn(id) ? over.reviewed : undefined;
            const replacing = one.refused && replaced?.draft === id && replaced.copies[0] === one.copies[0];
            const unchangedDraft = same && !carries(raw) && (one.draft
              ? (one.to || replacing) && messageId(raw) === (this.replies.messageIn(id) ?? reviewed?.id) && await this.unchangedReply(route, thread, id, one.to ?? null, one.copies[0], reviewed).catch(() => false)
              : one.refused && replaced?.state === "native" && replaced.copies[0] === one.copies[0]);
            if (unchangedDraft) await this.deleteDraft(route, id);
            else kept.set(id, how = same ? "filed" : "changed");
          }
          if (its.length || one.at < Date.now() - LISTED_MS) this.replies.settled(one.id, how);
        }
      }
    } catch (error) {
      await this.failed("mail.draft.discard", error);
    } finally {
      for (const key of retired) this.retired.delete(key);
    }
    return kept;
  }

  /** What Mail shows of the drafts in a conversation: none that is over, and which version his reply there is. */
  private async drafted(route: Route, thread: string, since: number): Promise<Drafts> {
    const mailbox = await sha256(route.id);
    return (drafts) => {
      const before = this.replies.find(mailbox, thread);
      const over = this.replies.over(mailbox, thread);
      const hidden = drafts.map(({ id, text }) => !(id && id === before?.draft) && over.some((one) => isOver(one, id, text)));
      if (over.length) void this.later(this.bury(route.key, thread));
      this.replies.seen(mailbox, thread, drafts.filter((_, i) => !hidden[i]).map(({ text }) => text), since);
      const row = this.replies.find(mailbox, thread);
      if (row?.version !== before?.version) this.host.saved?.();
      const shown = row && (row.state === "native" || drafts.some(({ text }) => row.copies.some((copy) => unchanged(text, copy))));
      if (!shown) return { over: hidden };
      const its = drafts.filter(({ id, text }, i) => !hidden[i] && (row.draft ? id === row.draft : row.copies.some((copy) => unchanged(text, copy))));
      return { over: hidden, saved: row.version, ...(its.length === 1 && its[0].id ? { saved_draft: its[0].id } : {}) };
    };
  }

  private async deleteDraft(route: Route, draft: string): Promise<void> {
    const key = `${route.key}:${draft}`;
    this.retired.add(key);
    try {
      await this.writer(route)("GMAIL_DELETE_DRAFT", { draft_id: draft });
    } catch (error) {
      if (!(error instanceof ComposioError) || error.status !== 404) throw error;
    } finally {
      this.retired.delete(key);
    }
  }

  /**
   * Saves a reply where Home finds it too, from before Gmail is asked: what he wrote before it is old from then on. There
   * is one for a conversation, so with `base` it takes the place of that version, and of no other.
   */
  private async saveReply(route: Route, thread: string, given: MailCompose, base?: number): Promise<Omit<Extract<MailAnswer, { type: "mail.draft" }>, "type" | "id">> {
    const mailbox = await sha256(route.id);
    const over = this.replies.overAs(mailbox, given);
    if (over) throw new Refusal(OVER_ERROR[over]);
    const his = this.replies.find(mailbox, thread);
    // Another of the drafts he has in this conversation, not the one kept here.
    if (base === undefined && given.draft && his?.draft && his.draft !== given.draft && his.composer !== given.key && !this.replies.ended(given.draft)) return { draft: await this.saveDraft(this.writer(route), given) };
    const before = base === undefined ? undefined : his;
    // One he pressed Send on is a message in the outbox by now, and these words come after it.
    const other = before && before.composer !== given.key && !this.outbox.items().some((item) => item.key === before.composer) ? before : undefined;
    if (other && other.version !== base) return { draft: other.draft ?? "", changed: { version: other.version, ...(other.text ? { text: other.text } : {}) } };
    const mail = other?.text && other.draft && !given.draft && !given.files?.length ? { ...given, draft: other.draft } : given;
    const row = other && this.replies.row(mailbox, thread);
    const version = this.replies.saving(mailbox, thread, { ...mail, draft: this.free(mail) });
    let draft: string | undefined;
    try {
      draft = await this.saveDraft(this.writer(route, mail.key.startsWith(AGENT_DRAFT)), mail);
    } finally {
      // Until Gmail has this one, the other is still his, so trying again takes its place then.
      if (row && !draft) this.replies.restore(row, version, mail.draft && mail.draft === other?.draft ? mail.text : undefined);
      else this.replies.saved(mailbox, thread, version, draft, mail.text);
      this.host.saved?.();
    }
    if (other && other.draft !== draft && !(other.state === "native" && given.draft) && !other.copies.some((copy) => unchanged(copy, mail.text))) {
      this.replies.end(mailbox, thread, other, mail);
      void this.later(this.bury(route.key, thread, other));
    }
    return { draft, version };
  }

  /** Leaves an agent's reply in his Drafts as the conversation's one draft. One he began himself stays instead. */
  async saveForAgent(account: string, mail: MailCompose, drafts: string[]): Promise<void> {
    const route = await this.route(account).catch((error) => { throw new Refusal(mailFailure(error)); });
    if (!mail.thread) return void await saveDraft(this.writer(route), mail);
    const mailbox = await sha256(route.id);
    this.replies.seen(mailbox, mail.thread, drafts, Date.now());
    const his = this.replies.find(mailbox, mail.thread);
    if (his && !his.composer?.startsWith(AGENT_DRAFT)) throw new Refusal("He has already begun his own reply there, and it stays. Give him your words instead.");
    const { changed } = await this.saveReply(route, mail.thread, { ...mail, key: AGENT_DRAFT + mail.key }, his?.version ?? 0);
    if (changed) throw new Refusal("Another reply changed that draft. These words weren't saved. Check Drafts before making another change.");
  }

  /** Something put together from a mailbox's reads, given up if the mailbox was removed while it was made. */
  private async from<T>(route: Route, make: (run: MailRun) => Promise<T>): Promise<T> {
    const revision = this.revision;
    const made = await make(this.reader(route));
    if (revision !== this.revision) await this.route(route.key);
    return made;
  }

  private async failed(type: string, error: unknown): Promise<string> {
    const reason = mailFailure(error);
    console.warn(JSON.stringify({ event: "mail_failed", type, error: error instanceof ComposioError ? error.summary : error instanceof Error ? error.name : "error" }));
    if (error instanceof ComposioError && error.status >= 400 && error.status < 500 && error.status !== 429) await this.forget();
    return reason;
  }

  private async label(message: Extract<MailRequest, { type: "mail.label" }>, live: () => boolean) {
    const { account, address, edit } = message;
    const label = edit && typeof edit === "object" && "label" in edit ? edit.label : undefined;
    if (this.labelling.has(account) || [...this.changingLabels].some((op) => op.account === account && op.label === label)) {
      throw new Refusal(LABEL_BUSY);
    }
    this.labelling.set(account, label);
    const revision = this.revision;
    const signal = AbortSignal.timeout(40_000);
    try {
      const route = await this.route(account);
      const apps = await this.host.apps();
      if (!apps || !await apps.activeAccount?.(route, signal, true)) throw new Refusal("That mailbox isn't connected");
      const run: MailRun = (tool, args) => {
        if (!live() || signal.aborted || revision !== this.revision) throw new Refusal("Reopen Labels to check the mailbox.");
        return apps.execute(tool, args, signal, { app: route.app, id: route.id });
      };
      return await editLabel(run, address, edit, (tool) => apps.gmailLabelFields?.(tool, signal) ?? Promise.resolve([]));
    } finally {
      this.labelling.delete(account);
    }
  }

  async handle(message: MailRequest, send: Answer, mind?: MailMind, live = () => true): Promise<void> {
    try {
      if (isMailRead(message)) await this.read(message, send);
      else if (message.type === "mail.help") send({ type: "mail.help", id: message.id, ...await this.help(message, mind) });
      else if (message.type === "mail.label") send({ type: "mail.labelled", id: message.id, ...await this.label(message, live) });
      else await this.write(message, send, live);
    } catch (error) {
      send({ type: "error", id: message.id, error: await this.failed(message.type, error) });
    }
  }

  private async read(message: MailRead, send: (answer: MailAnswer) => void): Promise<void> {
    const { id } = message;
    switch (message.type) {
      case "mail.accounts": {
        const checks = Array.isArray(message.checks) ? message.checks : [];
        const accounts = await Promise.all((await this.accounts()).map((route) => this.from(route, (run) => mailAccount(run, route.key, undefined,
          checks.filter((item) => item?.account === route.key).map((item) => item.label)))
          .catch(async (error) => ({ key: route.key, labels: [], error: await this.failed(message.type, error) }))));
        return send({ type: "mail.accounts", id, accounts });
      }
      case "mail.list": {
        const view = viewOf(message.view);
        const cursors = message.cursors && typeof message.cursors === "object" ? message.cursors : undefined;
        const wanted = cursors ? Object.keys(cursors) : message.accounts;
        if (wanted !== undefined && !Array.isArray(wanted)) throw new Refusal("That mailbox isn't connected");
        const routes = (await this.accounts()).filter(({ key }) => !wanted || wanted.includes(key));
        let left = routes.length;
        if (!left) return send({ type: "mail.page", id, left });
        await Promise.all(routes.map(async (route) => {
          const cursor = cursors?.[route.key];
          const page = await this.from(route, (run) => mailPage(run, route.key, view, typeof cursor === "string" ? cursor : undefined, undefined, sortedView(view) ? () => this.sorter(route) : undefined))
            .catch(async (error) => ({ account: route.key, rows: [], error: await this.failed(message.type, error) }));
          send({ type: "mail.page", id, page, left: --left });
        }));
        return;
      }
      case "mail.thread": {
        if (!gmailId(message.thread)) throw new Refusal("That conversation is gone");
        const route = await this.route(message.account);
        const drafts = await this.drafted(route, message.thread, Date.now());
        return send({ type: "mail.thread", id, thread: await this.from(route, (run) => mailThread(run, message.account, message.thread, undefined, () => this.sorter(route, true), drafts)) });
      }
      case "mail.body": {
        if (!gmailId(message.message)) throw new Refusal("That message is gone");
        return send({ type: "mail.body", id, message: await this.from(await this.route(message.account), (run) => mailBody(run, message.message)) });
      }
      case "mail.file": {
        const file = message.file as Partial<MailFile> | undefined;
        if (!gmailId(message.message) || typeof file?.id !== "string" || !file.id || file.id.length > 4096) throw new Refusal("That file is gone");
        const wanted = { id: file.id, name: typeof file.name === "string" ? file.name : "", mime: typeof file.mime === "string" ? file.mime.toLowerCase() : "" };
        return send({ type: "mail.file", id, ...await this.from(await this.route(message.account), (run) => mailFile(run, message.message, wanted, message.inline === true, AbortSignal.timeout(this.host.readMs ?? READ_MS), this.host.fetch)) });
      }
    }
  }
  private async help(message: Extract<MailRequest, { type: "mail.help" }>, mind?: MailMind) {
    const { kind } = message;
    if (!mind || !HELPS.includes(kind)) throw new Refusal("Mail can't do that yet");
    if (!gmailId(message.thread)) throw new Refusal("That conversation is gone");
    const gone = new AbortController();
    this.helping.set(gone, message.account);
    try { return await this.helped(message, mind, gone.signal); } finally { this.helping.delete(gone); }
  }

  private async helped(message: Extract<MailRequest, { type: "mail.help" }>, mind: MailMind, gone: AbortSignal) {
    const { kind } = message;
    const route = await this.route(message.account);
    const run = this.reader(route);
    const { subject, messages } = await mailWords(run, message.thread);
    gone.throwIfAborted();
    if (!messages.length) throw new Refusal("That conversation is gone");
    const signal = AbortSignal.any([gone, AbortSignal.timeout(HELP_MS)]);
    const to = kind === "reply" ? messages.filter((one) => !one.from.you).pop()?.from.email : undefined;
    const samples = to ? await sentWords(run, 4, to, signal).catch(() => []) : [];
    const style = kind === "reply" ? await this.style(route, run, mind, samples.length < 2, signal, gone).catch((error) => { void this.failed("mail.style", error); return undefined; }) : undefined;
    gone.throwIfAborted();
    const help = await mailHelp(mind.client, mind.model, {
      kind, subject, messages, now: Date.now(), timeZone: await this.host.timeZone?.() ?? "America/Los_Angeles", samples, ...(style ? { style } : {}), ...(typeof message.note === "string" ? { note: message.note } : {}),
    }, gone).catch((error) => {
      gone.throwIfAborted();
      if (error instanceof Refusal || limitReply(error)) throw error;
      void this.failed("mail.help", error);
      throw new Refusal("Remy couldn't finish that");
    });
    await this.route(message.account);
    return help;
  }

  private async styles(): Promise<Record<string, MailStyle>> {
    return await this.host.storage.get<Record<string, MailStyle>>(STYLES) ?? {};
  }

  /** How he writes from this mailbox: learned once from his sent mail, and only when there's nothing better to go by. */
  private async style(route: Route, run: MailRun, mind: MailMind, learn: boolean, signal: AbortSignal, gone: AbortSignal): Promise<MailStyle | undefined> {
    const kept = (await this.styles())[route.key];
    if ((kept && Date.now() - kept.at < STYLE_MS) || !learn) return kept;
    const revision = this.revision;
    const style = await mailStyle(mind.client, mind.model, await sentWords(run, 12, undefined, signal), Date.now(), gone);
    if (style && revision === this.revision) await this.host.storage.put(STYLES, { ...await this.styles(), [route.key]: style });
    return style;
  }

  private async write(message: Exclude<MailRequest, MailRead | { type: "mail.help" | "mail.label" }>, send: (answer: MailAnswer) => void, live: () => boolean): Promise<void> {
    const { id } = message;
    const session = this.sessions.get(message);
    const outbox = (keys?: unknown, writing?: unknown, checked?: string) => send({ type: "mail.outbox", id, items: this.outbox.items(), ...(checked && { checked }), ...(keys ? { spent: this.outbox.spent(keys) } : {}),
      ...(Array.isArray(writing) ? { over: writing.slice(0, WRITING_MAX).filter((one) => typeof one === "string" && this.replies.ended(one)) } : {}) });
    switch (message.type) {
      case "mail.change": {
        const change = changeOf(message.change);
        const threads = [...new Set(Array.isArray(message.threads) ? message.threads : [])];
        if (!threads.length || threads.length > CHANGES_MAX || !threads.every(gmailId)) throw new Refusal(threads.length > CHANGES_MAX ? `Change up to ${CHANGES_MAX} at a time` : "Those conversations are gone");
        const { account } = message;
        const tag = typeof change === "object" ? { account, label: change.label } : undefined;
        if (tag && this.labelling.get(account) === tag.label) throw new Refusal(LABEL_BUSY);
        const revision = this.revision;
        if (tag) this.changingLabels.add(tag);
        try {
          const run = this.reader(await this.route(account), tag ? () => live() && revision === this.revision : undefined);
          const done: string[] = [];
          const failed: { thread: string; error: string }[] = [];
          const left = [...threads];
          await Promise.all(Array.from({ length: CHANGES_AT_ONCE }, async () => {
            for (let thread = left.shift(); thread; thread = left.shift()) {
              try {
                await changeThread(run, thread, change);
                done.push(thread);
              } catch (error) {
                failed.push({ thread, error: await this.failed(message.type, error) });
              }
            }
          }));
          return send({ type: "mail.changed", id, done, failed });
        } finally {
          if (tag) this.changingLabels.delete(tag);
        }
      }
      case "mail.review.cancel":
        if (session) cancelReply(session, message.ticket);
        return send({ type: "ok", id });
      case "mail.review":
      case "mail.submit":
      case "mail.send": {
        const mail = composeOf(message.compose);
        const reply = !!mail.thread && !mail.forward;
        if (reply && (message.type === "mail.send" || (mail.draft_files && message.type === "mail.review" && message.draftHeaders !== true))) throw new Refusal(UPDATE_REPLY);
        const route = await this.route(mail.account);
        const mailbox = await sha256(route.id);
        let permit: ReplyPermit | undefined;
        if (message.type !== "mail.send") {
          const thread = mail.thread;
          if (!session || !thread || !reply) throw new Refusal(REVIEW_REPLY);
          const revision = () => {
            const saved = this.replies.find(mailbox, thread);
            return mail.draft ? [mail.draft, this.replies.messageIn(mail.draft)]
              : [saved?.version, saved?.draft, saved?.state, saved?.text];
          };
          const source = { account: route.id, thread, body: ["mail", mail] as const,
            plain: mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files
              ? [mail.to[0], mail.text] : undefined,
            read: () => reviewConversation(this.reader(route), thread, mail.to, revision, undefined, mail) };
          if (message.type === "mail.review") return send({ type: "mail.review", id, review: await prepareReply(session, source) });
          permit = await takeReply(session, source, message.ticket);
        }
        try {
          const over = this.replies.overAs(mailbox, mail);
          if (over && !(over === "sent" && this.outbox.knows(mail))) throw new Refusal(OVER_ERROR[over]);
          if (mail.thread && !mail.forward && mail.base === undefined) {
            const saved = this.replies.find(mailbox, mail.thread);
            if (saved?.composer === mail.key && (!mail.draft || mail.draft === saved.draft)
              && (!saved.tried || mail.seen || mail.shown || saved.triedHere)) mail.base = saved.version;
          }
          this.outbox.hold(mail, message.hold, permit);
        } catch (error) {
          permit?.release();
          throw error;
        }
        return outbox([mail.key]);
      }
      case "mail.unsend":
        this.outbox.undo(String(message.key));
        return outbox();
      case "mail.outbox.clear":
        this.outbox.clear(String(message.key));
        return outbox();
      case "mail.outbox":
        if (typeof message.check === "string" && await this.outbox.check(message.check)) return outbox(message.keys, message.writing, message.check);
        return outbox(message.keys, message.writing);
      case "mail.outbox.item":
        return send({ type: "mail.outbox.item", id, item: this.outbox.item(String(message.key)) });
      case "mail.draft.save": {
        const mail = composeOf(message.compose, true);
        if (mail.forward) throw new Refusal("A forward can't be saved as a draft yet");
        const route = await this.route(mail.account);
        if (this.outbox.items().some((item) => item.key === mail.key && item.state !== "failed" && item.state !== "unsure")) throw new Refusal("It's already on its way");
        if (mail.thread) return send({ type: "mail.draft", id, ...await this.saveReply(route, mail.thread, mail, typeof message.base === "number" ? message.base : undefined) });
        const draft = await this.saveDraft(this.writer(route, false, mail), mail, route.id);
        const old = message.replaces;
        if (old && gmailId(old.draft) && gmailId(old.opened) && !mail.draft && !mail.files?.length && !mail.draft_files && mail.opened && old.draft !== draft) {
          const read = this.reader(route);
          try {
            if (await sameDraft(read, draft, { ...mail, draft }) && await draftFiles(read, old.draft, old.opened) && !this.outbox.claims(mail.account, old.draft, mail.key)) await this.deleteDraft(route, old.draft);
          } catch (error) {
            await this.failed("mail.draft.discard", error);
          }
        }
        return send({ type: "mail.draft", id, draft, opened: mail.opened });
      }
      case "mail.draft.discard": {
        const target = message.draft;
        const draft = typeof target === "string" ? target : target?.id;
        if (!gmailId(draft) || (typeof target !== "string" && !gmailId(target?.opened))) throw new Refusal("That draft is gone");
        const route = await this.route(message.account);
        const mailbox = await sha256(route.id);
        const settle = this.replies.discarding(mailbox, draft, (key) => this.outbox.items().some((item) => item.key === key));
        try {
          // A window that was away may still have it open, and is told by its words.
          let text: string | undefined;
          if (typeof target !== "string") text = (await this.reviewedDraft(this.reader(route), draft, target.opened)).text;
          else if (!this.replies.threadOf(mailbox, draft)) text = await this.wordsIn(route, draft).catch(() => undefined);
          await this.deleteDraft(route, draft);
          const its = settle(true, text);
          if (its) this.host.over?.(route.key, its.thread, { draft, ...(its.key ? { key: its.key } : {}) });
        } catch (error) {
          settle(false);
          throw error;
        } finally {
          this.host.saved?.();
        }
        return send({ type: "ok", id });
      }
      case "mail.upload": {
        const file = fileOf(message);
        const { app } = await this.route(message.account);
        const apps = await this.host.apps();
        if (!apps) throw new Refusal("Cloud apps aren't available");
        return send({ type: "mail.upload", id, ...await apps.upload("GMAIL_SEND_EMAIL", { app, ...file }) });
      }
      default:
        throw new Refusal("Mail can't do that yet");
    }
  }
}
