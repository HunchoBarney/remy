import type OpenAI from "openai";
import { type AccountRoute, ComposioError, DraftNotStarted, connectionKey, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { sha256 } from "./homes.ts";
import { limitReply, transient } from "./keys.ts";
import { reviewConversation } from "./gmail-conversation.ts";
import { cancelReply, prepareReply, type ReplyPermit, REVIEW_REPLY, type Session, takeReply, UPDATE_REPLY } from "./gmail-review.ts";
import { type MailAnswer, type MailCompose, type MailFile, type MailOut, type MailRequest, type MailView, DRAFT_CHANGED, DRAFT_INCOMING, OVER_ERROR } from "./mail-contract.ts";
import { mailHelp, type MailStyle, mailStyle } from "./mail-help.ts";
import { editLabel } from "./mail-labels.ts";
import { MailOutbox } from "./mail-outbox.ts";
import type { Judged } from "./mail-judge.ts";
import { carries, deliveryText, draftFiles, draftMade, type Drafts, draftIds, editingDraft, gmailId, inFlightDraft, mailAccount, mailBody, mailFile, mailPage, type MailRun, mailThread, mailWords, messageId, onlyTo, sameDraft, sameReplyDraft, sentEvidence, sentWords, type Sorter, threadId, threadMessages, type UnsentDraft, unseenIn, unsentDraft, unseen } from "./mail-read.ts";
import { changeOf, changeThread, composeOf, deliver, DraftSaves, fileOf, replyHistory, saveDraft, sentCopy, StandaloneSaves } from "./mail-send.ts";
import { type MailSent, mailSent, mailSort, sortedView } from "./mail-sort.ts";
import type { Sql } from "./memory.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { AGENT_DRAFT, isOver, reviewable, savedSource, sameBeside, sameNative, type SavedReply, SavedReplies, unchanged } from "./saved-replies.ts";

const draftProof = async (mail: MailCompose, draft: string, message: string) => "draft:" + await sha256(JSON.stringify([mail.account, draft, message, mail.files?.map(({ key }) => key) ?? []]));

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
  get mailboxRevision() { return this.revision; }
  private readonly labelling = new Map<string, string | undefined>();
  private readonly changingLabels = new Set<{ account: string; label: string }>();
  /** The Gmail draft each message he's writing was last saved as, and whether with files, so saves of one message follow each other. */
  private readonly drafts = new DraftSaves((mail, draft) => this.free(mail, draft));
  private readonly standalone = new StandaloneSaves((mail, draft) => this.free(mail, draft));
  /** Drafts being deleted, by mailbox: what he saves meanwhile goes in a new one. */
  private readonly retired = new Set<string>();
  private readonly accepted = new WeakMap<MailCompose, { revision: number; id: string }>();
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
      ...replyHistory(host.sql, async (account) => {
        const route = await this.route(account);
        return { run: this.reader(route), id: route.id };
      }),
      draftHistory: async (mail) => this.replies.draftHistory(await sha256((await this.route(mail.account)).id), mail),
      held: async (mail) => {
        if (!mail.thread) return;
        const mailbox = await sha256((await this.route(mail.account)).id);
        const saved = this.replies.find(mailbox, mail.thread);
        if (!saved?.tried?.startsWith("gmail:" + mailbox + ":") || saved.to !== mail.to[0].toLowerCase()) return;
        const row = this.host.sql.exec("SELECT at, text FROM feed_unsure WHERE item = ?", saved.tried).toArray()[0];
        if (!row || deliveryText(String(row.text)) !== deliveryText(mail.text)) return;
        const same = saved.triedHere === true && saved.composer === mail.key && !!mail.draft && saved.draft === mail.draft
          && (mail.base === undefined || mail.base === saved.version) && deliveryText(saved.text) === deliveryText(mail.text);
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
        if (over) return this.later(this.draftOf(mail).then(async (id) => {
          if (id && mail.draft_files) this.replies.deleted(id);
          await this.end(account, thread, over);
        }));
        const saved = this.drafts.get(mail.key);
        const id = reply ? mail.draft : await this.draftOf(mail);
        const dropped = await this.dropDraft(mail, id, mailbox && reply ? this.replies.find(mailbox, thread) : undefined);
        if (reply && saved && this.drafts.get(mail.key) === saved) this.drafts.delete(mail.key);
        if (!dropped || !mailbox) return;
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
  private writer(route: Route, agent = false, received?: (made: NonNullable<ReturnType<typeof draftMade>>) => void, before?: () => void, composing?: MailCompose, permit?: ReplyPermit): MailRun {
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
      before?.();
      const data = await apps.execute(tool, args, undefined, { app: route.app, id: route.id });
      const made = tool === "GMAIL_CREATE_EMAIL_DRAFT" || tool === "GMAIL_UPDATE_DRAFT" ? draftMade(data) : undefined;
      if (composing && (update || tool === "GMAIL_CREATE_EMAIL_DRAFT")) {
        if (files && (!made || made.draft !== update || await draftFiles(read, made.draft, made.message) !== files)) throw new Refusal("Open the draft to check its files again.");
        composing.opened = made?.message;
      }
      if (made) {
        const revision = composing && !composing.thread ? await draftProof(composing, made.draft, made.message) : made.message;
        this.replies.made(made.draft, revision, agent ? "agent" : "saved");
        received?.(made);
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
    const revision = this.revision;
    const route = await this.route(mail.account), timeZone = await this.host.timeZone?.();
    const { thread, seen, shown } = mail;
    if (thread && seen) {
      const mailbox = await sha256(route.id);
      const unsent = await unseen(this.reader(route), thread, seen, undefined, undefined, (drafts) => this.replies.his(mailbox, thread, drafts));
      if (unsent) throw new Refusal(unsent.text);
    } else if (thread && shown) {
      const unsent = await unseen(this.reader(route), thread, shown, undefined, { after: "you opened this" });
      if (unsent) throw new Refusal(unsent.why);
    }
    const mailbox = await sha256(route.id);
    const selected = thread && !mail.forward && (mail.draft || mail.base) ? this.replies.find(mailbox, thread) : undefined;
    if (thread && !mail.forward && (mail.draft || mail.base) && await this.rewritten(route, mail)) throw new Refusal(DRAFT_CHANGED);
    const approved = () => {
      if (revision !== this.revision || this.outbox.item(mail.key).state !== "sending") throw new Refusal("Check your mailbox before sending");
      if (selected && thread && this.replies.find(mailbox, thread)?.version !== selected.version) throw new Refusal(DRAFT_CHANGED);
    };
    const write = this.writer(route, false, undefined, approved, !mail.thread || (permit && mail.draft_files) ? mail : undefined, permit);
    const result = await deliver(write, mail, timeZone, !!permit).finally(() => this.sent.delete(mail.account));
    if (result.id && result.id !== mail.opened) this.accepted.set(mail, { revision, id: result.id });
    return result;
  }

  private later(work: Promise<unknown>): void | Promise<void> {
    if (this.host.later) this.host.later(work);
    else return work.then(() => {}, () => {});
  }

  /** The Gmail draft a message was saved as, also by a save still under way. */
  private async draftOf(mail: MailCompose): Promise<string | undefined> {
    if (mail.thread) { this.drafts.delete(mail.key); return mail.draft; }
    const saved = this.standalone.get(mail.key);
    this.standalone.delete(mail.key);
    return saved?.account === mail.account ? await saved.saved.then((one) => one.draft, () => mail.draft) : mail.draft;
  }

  private async dropDraft(mail: MailCompose, draft: string | undefined, his?: SavedReply): Promise<boolean> {
    if (!draft || his?.draft === draft) return false;
    if (mail.draft_files) return his?.state !== "native" && draft === mail.draft;
    try {
      const route = await this.route(mail.account);
      let before: (() => void) | undefined;
      if (mail.thread && !mail.forward) {
        const { thread, opened } = mail;
        if (!opened || draft !== mail.draft || this.replies.messageIn(draft) !== opened) return false;
        const run = this.reader(route);
        const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, "receipt"), draftIds(run)]);
        const raw = messages.find((one) => messageId(one) === mail.opened && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
        if (!raw || ids.get(opened) !== draft || this.replies.messageIn(draft) !== opened) return false;
        const current = unsentDraft(raw);
        if (current.bodyIssue) return false;
        const accepted = this.accepted.get(mail);
        if (!accepted || accepted.revision !== this.revision || threadId(raw) !== thread || this.free(mail) !== draft) return false;
        const copy = messages.find((one) => messageId(one) === accepted.id && threadId(one) === thread);
        if (!copy || !gmailLabels(copy).has("SENT") || gmailLabels(copy).has("DRAFT") || gmailLabels(copy).has("TRASH")) return false;
        const scope = await this.drafts.uploadScope(mail, draft, opened);
        const entry = [...this.drafts].find(([, saved]) => saved.version === mail.base && saved.uploads?.scope === scope);
        if (!entry) return false;
        const [key, saved] = entry;
        if (!saved.uploads || await saved.id !== draft || carries(raw) !== !!saved.uploads.files.length
          || !await editingDraft(raw, current.text, mail, await this.drafts.uploaded(mail, opened))) return false;
        const mailbox = await sha256(route.id);
        before = () => {
          if (accepted.revision !== this.revision || this.outbox.item(mail.key).state !== "sending"
            || this.outbox.claims(mail.account, draft, mail.key) || this.drafts.get(key) !== saved
            || this.replies.messageIn(draft) !== opened || this.replies.ended(draft) || this.replies.threadOf(mailbox, draft)
            || this.replies.find(mailbox, thread)?.version !== his?.version) throw new Refusal(DRAFT_CHANGED);
        };
      } else {
        const proof = this.replies.messageIn(draft);
        if (!mail.opened || proof !== await draftProof(mail, draft, mail.opened) || !await sameDraft(this.reader(route), draft, mail)) return false;
        if (this.replies.messageIn(draft) !== proof) return false;
      }
      await this.deleteDraft(route, draft, before);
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

  private async rewritten(route: Route, mail: MailCompose, updated?: string): Promise<boolean> {
    const { thread, draft, base } = mail;
    const opened = updated ?? mail.opened;
    if (!thread) return false;
    if (!draft || !opened) return true;
    const run = this.reader(route);
    const mailbox = await sha256(route.id);
    const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, "receipt"), draftIds(run)]).catch(() => { throw new Refusal(DRAFT_CHANGED); });
    if (messages.some((one) => !messageId(one) || threadId(one) !== thread)) return true;
    const unsent = mail.seen
      ? await unseenIn(messages, mail.seen, undefined, (drafts) => this.replies.his(mailbox, thread, drafts))
      : mail.shown && await unseenIn(messages, mail.shown, { after: "you opened this" });
    if (unsent) throw new Refusal(mail.seen ? unsent.text : unsent.why);
    const raw = messages.find((one) => messageId(one) === opened && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
    if (!raw || ids.get(opened) !== draft || (updated && !mail.opened_kept)) return true;
    const current = unsentDraft(raw);
    if (updated) return !!current.bodyIssue || !await editingDraft(raw, mail.text, { ...mail, opened_cc: undefined, opened_people: undefined, opened_files: undefined });
    const row = this.replies.find(mailbox, thread);
    const uploaded = await this.drafts.uploaded(mail, opened);
    if (carries(raw) && !mail.draft_files && !uploaded) return true;
    if (row?.draft === draft && (uploaded || mail.draft_files || mail.shown || mail.opened_cc !== undefined || mail.opened_people !== undefined || mail.opened_files !== undefined) && !await editingDraft(raw, current.text, savedSource(row, mail, base) ?? mail, uploaded)) return true;
    if (row?.draft === draft) return base !== row.version || row.state !== "saved" || !this.replies.tracked(row, current) || (!!row.to && current.plainTo !== row.to);
    return !!current.bodyIssue || !await editingDraft(raw, current.text, mail, uploaded);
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
  async over(account: string, thread: string, over: SavedReply, replacedTo?: string): Promise<Over> {
    if (replacedTo && reviewable(over, replacedTo)) await this.removeReplaced(await this.route(account), thread, over, replacedTo);
    const kept = await this.bury(account, thread, undefined, over);
    const why = over.draft && kept.get(over.draft);
    return { ...(over.draft && !why ? { draft: over.draft } : {}), ...(over.composer && !over.composer.startsWith(AGENT_DRAFT) && why !== "filed" ? { key: over.composer } : {}) };
  }

  async sentElsewhere(account: string | undefined, { thread, draft }: { thread?: string; draft?: string }): Promise<void> {
    const routes = await this.accounts();
    const route = account ? routes.find(({ id }) => id === account) : routes.length === 1 ? routes[0] : undefined;
    if (!route) return;
    const its = thread ?? (draft && this.replies.threadOf(await sha256(route.id), draft));
    if (its) this.host.over?.(route.key, its, {});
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
        const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, true), draftIds(run)]);
        const his = this.replies.find(mailbox, thread)?.draft;
        const drafts = messages.flatMap((raw) => {
          const id = gmailLabels(raw).has("DRAFT") ? ids.get(messageId(raw) ?? "") : undefined;
          return id && id !== his ? [{ id, raw }] : [];
        });
        for (const one of this.replies.over(mailbox, thread)) {
          const its = drafts.filter(({ id }) => id === one.draft);
          let how: "gone" | "changed" | "filed" = "gone";
          for (const { id, raw } of its) {
            const current = unsentDraft(raw);
            const same = this.replies.tracked(one, { ...current, draft: id }) && (!one.to || current.plainTo === one.to);
            const reviewed = over?.draft === id && over.copies[0] === one.copies[0] && !this.replies.messageIn(id) ? over.reviewed : undefined;
            const replacing = one.refused && replaced?.draft === id && replaced.copies[0] === one.copies[0];
            const unchangedDraft = same && !carries(raw) && (one.to || replacing) && messageId(raw) === one.message
              && await this.unchangedReply(route, thread, id, one.to ?? null, one.copies[0], reviewed).catch(() => false);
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
      const before = this.replies.find(mailbox, thread), over = this.replies.over(mailbox, thread);
      const hidden = drafts.map((one) => !(one.draft && one.draft === before?.draft) && over.some((prior) => isOver(prior, one)));
      if (over.length) void this.later(this.bury(route.key, thread));
      const active = drafts.filter((_, i) => !hidden[i]);
      this.replies.seen(mailbox, thread, active, since);
      const row = this.replies.find(mailbox, thread);
      if (row?.version !== before?.version) this.host.saved?.();
      const matches = ({ text }: UnsentDraft) => row?.copies.some((copy) => unchanged(text, copy));
      if (!row || (row.state !== "native" && !drafts.some(matches))) return { over: hidden };
      const its = active.filter((one) => row.draft ? one.draft === row.draft : matches(one));
      const one = its.length === 1 && its[0].draft ? its[0] : undefined;
      return { over: hidden, saved: row.version, ...(one && { saved_draft: one.draft }), ...(one && reviewable(row, one.plainTo) && sameNative(row, active) && { saved_opened: one.id }) };
    };
  }

  private async deleteDraft(route: Route, draft: string, before?: () => void): Promise<void> {
    const key = `${route.key}:${draft}`;
    this.retired.add(key);
    try {
      await this.writer(route, false, undefined, before)("GMAIL_DELETE_DRAFT", { draft_id: draft });
    } catch (error) {
      if (!(error instanceof ComposioError) || error.status !== 404) throw error;
    } finally {
      this.retired.delete(key);
    }
  }

  private async withoutUploads(route: Route, mailbox: string, thread: string, mail: MailCompose, base: number | undefined, revision: number) {
    const { draft, opened, shown, key } = mail;
    const check = new Refusal("Check your draft in Gmail, then open the conversation again before saving.");
    if (!draft || !opened || !shown) throw check;
    const his = this.replies.find(mailbox, thread);
    const primary = his?.draft === draft;
    if (primary ? his.state !== "saved" || his.version !== base || his.revisions?.[0]?.id !== opened : base !== undefined || his?.composer === key) throw check;
    const scope = await this.drafts.uploadScope(mail, draft, opened);
    const entry = [...this.drafts].find(([, one]) => one.version === base && one.uploads?.scope === scope);
    const source = await this.drafts.uploaded(mail, opened);
    if (!source || !entry || await entry[1].id !== draft) throw check;
    const [name, saved] = entry;
    let creating = false;
    const guard = () => {
      if (revision !== this.revision || this.drafts.get(name) !== saved || saved.uploads !== (creating ? undefined : source)
        || this.replies.messageIn(draft) !== opened || this.replies.find(mailbox, thread)?.version !== his?.version
        || this.replies.ended(draft) || this.outbox.claims(route.key, draft, key) || this.outbox.approved(route.key, draft, key)) throw check;
    };
    const run = this.reader(route);
    const read = async (made?: { draft: string; message: string }) => {
      const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, true), draftIds(run)]);
      const find = (id: string) => messages.find((one) => messageId(one) === id && threadId(one) === thread && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
      const old = find(opened);
      if (!old || ids.get(opened) !== draft || (primary && !this.replies.tracked(his, unsentDraft(old)))
        || !await editingDraft(old, unsentDraft(old).text, mail, source)) throw check;
      if (await unseenIn(messages, shown, { after: "you opened this" })) throw new Refusal(DRAFT_INCOMING);
      if (made) {
        const next = find(made.message);
        if (!next || ids.get(made.message) !== made.draft || unsentDraft(next).bodyIssue
          || !await editingDraft(next, mail.text, { ...mail, opened_files: undefined, opened_cc: undefined, opened_people: undefined })) throw check;
        return { ...unsentDraft(next), draft: made.draft };
      }
    };
    await read();
    let receipt: ReturnType<typeof draftMade>;
    const write = this.writer(route, false, (made) => { receipt = made; }, () => {
      guard();
      if (this.retired.has(`${route.key}:${draft}`)) throw check;
      creating = true;
      saved.uploads = undefined;
    });
    let next: string;
    try {
      next = await saveDraft(write, { ...mail, draft: undefined });
    } catch (error) {
      if (creating && !receipt && (error instanceof DraftNotStarted || (error instanceof ComposioError && !unknownOutcome(error)))) {
        guard();
        saved.uploads = source;
      }
      throw error;
    }
    if (!receipt || next !== receipt.draft || next === draft || next === his?.draft || receipt.message === opened) throw check;
    const made = receipt;
    const uploads = await this.drafts.uploadProof(mail, next, made.message);
    const replacement = await read(made);
    const ready = () => {
      guard();
      if (this.replies.messageIn(next) !== made.message || this.free(mail, next) !== next || this.outbox.approved(route.key, next)) throw check;
    };
    ready();
    await this.deleteDraft(route, draft, ready);
    ready();
    const version = primary ? this.replies.saving(mailbox, thread, { ...mail, draft: next }) : undefined;
    if (version !== undefined) this.replies.saved(mailbox, thread, version, next, mail.text, his?.revisions?.[0]?.beside, false, made);
    if (his?.state === "native" && his.revisions && replacement) {
      const drafts = his.revisions.map((one, i) => one.draft === draft ? replacement : { ...one, text: his.copies[i] });
      this.replies.seen(mailbox, thread, drafts, Date.now());
    }
    this.drafts.delete(name);
    this.drafts.set(primary ? key : `draft:${route.key}:${next}`, { id: Promise.resolve(next), files: false, version, uploads });
    this.host.saved?.();
    return { draft: next, opened: made.message, version };
  }

  /**
   * Saves a reply where Home finds it too, from before Gmail is asked: what he wrote before it is old from then on. There
   * is one for a conversation, so with `base` it takes the place of that version, and of no other.
   */
  private async saveReply(route: Route, thread: string, given: MailCompose, base?: number): Promise<Omit<Extract<MailAnswer, { type: "mail.draft" }>, "type" | "id">> {
    const revision = this.revision;
    const mailbox = await sha256(route.id);
    const over = this.replies.overAs(mailbox, given);
    if (over) throw new Refusal(OVER_ERROR[over]);
    if (given.opened_files !== undefined && !given.files?.length) return this.withoutUploads(route, mailbox, thread, given, base, revision);
    const his = this.replies.find(mailbox, thread);
    // Another of the drafts he has in this conversation, not the one kept here.
    if (base === undefined && given.draft && given.draft !== his?.draft && !this.replies.ended(given.draft)) {
      const { draft, opened } = given;
      const check = new Refusal(given.draft_files ? "Open this draft again and check its files before saving." : "Check your draft in Gmail, then open the conversation again before saving.");
      const native = his?.state === "native" && his.revisions && his.revisions.length > 1
        && his.revisions.some((one) => one.draft === draft && (one.id === opened || this.replies.messageIn(draft) === opened));
      if (!opened || (his && ((!his.draft && !native) || his.composer === given.key))) throw check;
      const run = this.reader(route);
      let receipt: ReturnType<typeof draftMade>;
      const write = this.writer(route, false, (made) => { receipt = made; }, () => {
        if (revision !== this.revision || this.outbox.approved(route.key, draft, given.key)
          || this.free(given) !== draft || this.replies.find(mailbox, thread)?.version !== his?.version) throw check;
      });
      const saved = await this.drafts.save(async (tool, args) => {
        if (tool !== "GMAIL_UPDATE_DRAFT" || args.draft_id !== draft) throw check;
        const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, true), draftIds(run)]).catch(() => { throw check; });
        if (given.shown && await unseenIn(messages, given.shown, { after: "you opened this" })) throw new Refusal(DRAFT_INCOMING);
        const raw = messages.find((one) => messageId(one) === opened && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
        if (!raw || ids.get(opened) !== draft || !await editingDraft(raw, unsentDraft(raw).text, given, await this.drafts.uploaded(given, opened))) throw check;
        return write(tool, args);
      }, given, undefined, `draft:${given.account}:${draft}`);
      if (saved !== draft || (given.draft_files && (!receipt || receipt.draft !== draft || receipt.message === opened || await this.rewritten(route, given, receipt.message)))) throw check;
      return { draft, ...(receipt?.draft === draft && receipt.message === this.replies.messageIn(draft) && { opened: receipt.message }) };
    }
    const before = base === undefined ? undefined : his;
    const prior = this.drafts.get(given.key);
    const reviewed = before?.state === "saved" && before.version === base && before.composer === given.key && given.shown
      && given.draft && given.draft === before.draft && before.revisions?.[0]?.id;
    if (reviewed && !given.opened && given.files?.length && prior?.version === base && prior?.uploads
      && this.replies.messageIn(given.draft) === reviewed && await this.drafts.uploaded(given, reviewed) === prior.uploads) given = { ...given, opened: reviewed };
    if (revision !== this.revision) throw new Refusal(DRAFT_CHANGED);
    const confirmed = reviewed && reviewed === given.opened;
    // One he pressed Send on is a message in the outbox by now, and these words come after it.
    const other = before && (before.composer === given.key
      ? before.state === "saved" && before.version !== base
      : !this.outbox.items().some((item) => item.key === before.composer)) ? before : undefined;
    if (other && other.version !== base) return { draft: other.draft ?? "", changed: { version: other.version, ...(other.text && given.to.length === 1 && other.to === given.to[0].toLowerCase() ? { text: other.text } : {}) } };
    if (his?.state === "native" && given.draft && !other) throw new Refusal("Open the conversation again and check your draft before saving.");
    let retained: UnsentDraft | undefined;
    if (his && (other?.state === "native" || ((his.state === "saved" || his.state === "failed") && (his.draft || his.revisions?.[0]?.id) && (other || his.composer === given.key || (given.draft && given.draft === his.draft))))) {
      const { changedDrafts, beside } = await this.checkDraft(route, mailbox, thread, his, given, base);
      retained = beside;
      if (revision !== this.revision || this.replies.find(mailbox, thread)?.version !== his.version) throw new Refusal("Your draft changed. Open the conversation again before saving.");
      if (changedDrafts) {
        this.replies.seen(mailbox, thread, changedDrafts, Date.now());
        const changed = this.replies.find(mailbox, thread);
        if (!changed || changed.version === his.version) throw new Refusal("Check your draft in Gmail before saving.");
        this.host.saved?.();
        return { draft: "", changed: { version: changed.version } };
      }
      if (given.draft || other || (!his.to && base === undefined)) this.drafts.delete(given.key);
    } else if (given.draft && !this.replies.ended(given.draft)) {
      if (base !== undefined || his?.draft !== given.draft || !this.retired.has(`${given.account}:${given.draft}`)) {
        throw new Refusal("Open the conversation again and check your draft before saving.");
      }
      this.drafts.delete(given.key);
      given = { ...given, draft: undefined };
    }
    const mail = other?.text && other.draft && !given.draft && !given.files?.length ? { ...given, draft: other.draft } : given;
    const row = (other || confirmed) ? this.replies.row(mailbox, thread) : undefined;
    const native = other?.state === "native" && other.revisions?.length === 1 ? other.revisions[0] : undefined;
    const beside = native?.id && other && !given.draft && !(mail.to.length === 1 && reviewable(other, mail.to[0]))
      ? { ...native, text: other.copies[0] }
      : retained;
    const version = this.replies.saving(mailbox, thread, { ...mail, draft: this.free(mail) });
    let draft: string | undefined, receipt: ReturnType<typeof draftMade>;
    try {
      const write = this.writer(route, mail.key.startsWith(AGENT_DRAFT), (made) => { receipt = made; });
      const saved = await this.drafts.save(write, mail, version);
      if (mail.draft_files && (!receipt || receipt.draft !== mail.draft || receipt.message === mail.opened || await this.rewritten(route, mail, receipt.message))) throw new Refusal(DRAFT_CHANGED);
      draft = saved;
    } catch (error) {
      if (confirmed && row && !receipt && (error instanceof DraftNotStarted || (error instanceof ComposioError && !unknownOutcome(error)))
        && revision === this.revision && this.replies.find(mailbox, thread)?.version === version && this.drafts.get(mail.key)?.version === version
        && mail.draft && this.replies.messageIn(mail.draft) === mail.opened && this.free(mail) === mail.draft && !this.outbox.approved(route.key, mail.draft, mail.key)) {
        this.replies.restore(row, version);
        if (prior && prior.version === base) this.drafts.set(mail.key, prior);
      }
      throw error;
    } finally {
      // Until Gmail has this one, the other is still his, so trying again takes its place then.
      if (other && row && !draft) this.replies.restore(row, version, mail.draft && mail.draft === other.draft ? mail.text : undefined);
      else this.replies.saved(mailbox, thread, version, draft, mail.text, beside, draft === mail.draft || draft === his?.draft, receipt);
      this.host.saved?.();
    }
    if (other && other.draft !== draft && !(other.state === "native" && given.draft) && (other.state === "native" || !other.copies.some((copy) => unchanged(copy, mail.text)))) {
      this.replies.end(mailbox, thread, other, mail);
      if (mail.to.length === 1 && reviewable(other, mail.to[0])) this.later(this.removeReplaced(route, thread, other, mail.to[0]));
      else if (other.state !== "native") this.later(this.bury(route.key, thread, other));
    }
    const saved = this.replies.find(mailbox, thread);
    const opened = saved?.version === version && saved.draft === draft ? saved.revisions?.[0]?.id : undefined;
    return { draft, version, ...(opened && { opened }) };
  }

  private async checkDraft(route: Route, mailbox: string, thread: string, other: SavedReply, given: MailCompose, base?: number): Promise<{ changedDrafts?: UnsentDraft[]; beside?: UnsentDraft }> {
    const check = new Refusal(given.draft_files ? "Open this draft again and check its files before saving." : "Check your draft in Gmail, then open the conversation again before saving.");
    const run = this.reader(route);
    const messages = await threadMessages(run, thread, undefined, true).catch(() => { throw check; });
    if (given.shown && await unseenIn(messages, given.shown, { after: "you opened this" })) throw new Refusal(DRAFT_INCOMING);
    const drafts = messages.filter((one) => gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
    const current = this.replies.active(mailbox, thread, drafts.map(unsentDraft));
    const first = other.revisions?.[0];
    const raw = drafts.find((one) => messageId(one) === first?.id);
    if (!first?.id || !raw) return { changedDrafts: current };
    const observed = unsentDraft(raw);
    if (observed.bodyIssue || (given.draft_files && !carries(raw))) throw check;
    if (other.state === "native" ? !sameNative(other, current) : !this.replies.tracked(other, observed)) return { changedDrafts: current };
    const opened = given.draft && given.opened === first.id;
    const inMail = given.draft_files ? check : new Refusal("Review your unsent reply in Mail before replacing it.");
    const uploaded = await this.drafts.uploaded(given, first.id);
    if (given.draft && carries(raw) && !given.draft_files && !uploaded) throw inMail;
    const has = given.opened_cc !== undefined || given.opened_people !== undefined || given.opened_files !== undefined;
    if ((has || ((given.shown || given.draft_files) && given.opened)) && !opened) throw inMail;
    if (given.draft_files && !given.opened && base === other.version && given.draft === other.draft) given.opened = first.id;
    const source = !given.draft && savedSource(other, given, base);
    if ((source || uploaded || given.draft_files || (opened && given.shown) || has) && !await editingDraft(raw, observed.text, source || given, uploaded)) throw inMail;
    const retry = other.state === "failed";
    if (retry) {
      if (!first.savedVersion || first.savedVersion !== base || other.composer !== given.key || !given.draft || given.draft !== other.draft
        || other.copies[1] === undefined || !await editingDraft(raw, other.copies[1], given, uploaded)) throw inMail;
    } else if (other.state === "native") {
      if (!given.draft && current.some((one) => one.copied)) throw inMail;
    } else if (other.to) {
      if (observed.plainTo !== other.to) throw check;
      if (!opened && !source && (base !== undefined || other.composer !== given.key) && (given.to.length !== 1 || given.to[0].toLowerCase() !== other.to)) throw inMail;
    } else if (!opened && (base !== undefined || given.draft)) {
      const kept = given.draft && (given.draft_files || given.cc?.length || given.bcc?.length || given.to.length > 1 || given.files?.length);
      const continuing = other.state === "saved" && other.composer === given.key && base === other.version
        && given.draft === other.draft && observed.plainTo && !other.text;
      if ((!kept && !continuing) || !await editingDraft(raw, other.copies[0], given, uploaded)) throw inMail;
    }
    if (other.state === "native" && !given.draft && (current.length !== 1 || given.to.length !== 1 || !onlyTo(raw, given.to[0].toLowerCase()))) return {};
    const ids = await draftIds(run).catch(() => { throw check; });
    const draft = ids.get(first.id);
    if (!draft || (first.draft && first.draft !== draft) || (given.draft && given.draft !== draft)) throw check;
    if (other.state === "native") {
      if (given.draft) {
        if (!opened || current.length !== 1 || !await editingDraft(raw, other.copies[0], given, uploaded)) throw check;
      } else if (!reviewable(other, given.to[0]) || current[0].plainTo !== given.to[0].toLowerCase()) throw check;
    }
    const beside = first.beside;
    if (beside && (retry || (other.state === "saved" && base === other.version)) && given.draft === draft
      && current.some((one) => sameBeside(one, beside)) && (!beside.draft || ids.get(beside.id) === beside.draft)) return { beside };
    return {};
  }

  private async removeReplaced(route: Route, thread: string, other: SavedReply, to: string): Promise<void> {
    try {
      const first = other.revisions?.[0], copy = reviewable(other, to);
      if (!first || !copy) return;
      const run = this.reader(route);
      const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, true), draftIds(run)]);
      const raw = messages.find((one) => messageId(one) === first.id && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
      const draft = ids.get(first.id);
      if (raw && draft && (!first.draft || first.draft === draft)) {
        const current = unsentDraft(raw);
        if (current.text === copy && current.plainTo === to.toLowerCase() && !carries(raw)
          && await sameReplyDraft(run, thread, draft, first.id, to, copy)) await this.deleteDraft(route, draft);
      }
    } catch (error) {
      await this.failed("mail.draft.discard", error);
    }
  }

  /** Leaves an agent's reply in his Drafts as the conversation's one draft. One he began himself stays instead. */
  async saveForAgent(account: string, mail: MailCompose, drafts: string[]): Promise<void> {
    const route = await this.route(account).catch((error) => { throw new Refusal(mailFailure(error)); });
    if (!mail.thread) return void await saveDraft(this.writer(route), mail);
    const mailbox = await sha256(route.id);
    this.replies.seen(mailbox, mail.thread, drafts.map((text) => ({ id: "", text })), Date.now());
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
        const thread = await this.from(route, (run) => mailThread(run, message.account, message.thread, undefined, () => this.sorter(route, true), drafts));
        const { resume } = message;
        const uploads = resume && await this.drafts.resume(thread, resume);
        return send({ type: "mail.thread", id, thread, ...(uploads && resume && this.replies.messageIn(resume.draft) === uploads.id && { uploads }) });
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
        const connected = this.revision;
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
            return mail.draft ? [mail.draft, this.replies.messageIn(mail.draft), saved?.version, saved?.revisions?.[0]?.id]
              : [saved?.version, saved?.draft, saved?.state, saved?.text];
          };
          const source = { account: route.id, thread, body: ["mail", { ...mail }] as const,
            plain: mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files
              ? [mail.to[0], mail.text] : undefined,
            read: () => reviewConversation(this.reader(route), thread, mail.to, revision, undefined, mail) };
          if (message.type === "mail.review") return send({ type: "mail.review", id, review: await prepareReply(session, source) });
          permit = await takeReply(session, source, message.ticket);
        }
        try {
          const over = this.replies.overAs(mailbox, mail);
          if (over && !(over === "sent" && this.outbox.knows(mail))) throw new Refusal(OVER_ERROR[over]);
          const row = mail.thread && !mail.forward ? this.replies.find(mailbox, mail.thread) : undefined;
          if (mail.thread && !mail.forward && mail.draft && !mail.opened && mail.base === undefined && !mail.draft_files && !over && this.replies.discarded(mailbox, mail.draft)) delete mail.draft;
          if (over === "sent" && !row && mail.thread && mail.draft && !mail.opened && mail.base === undefined && !mail.draft_files) mail.opened = this.replies.sentRevision(mailbox, mail.thread, mail);
          const revision = row?.revisions?.[0]?.id;
          if (row?.state === "saved" && row.draft && revision && (!mail.draft || mail.draft === row.draft)) {
            const own = row.composer === mail.key && this.drafts.get(mail.key)?.version === row.version;
            const approved = mail.base === row.version && (mail.draft === row.draft || own);
            const saved = mail.base === undefined && own && (mail.draft === row.draft
              || (!mail.draft && row.copies[0] === mail.text && row.to && mail.to.length === 1 && row.to === mail.to[0].toLowerCase()));
            if ((approved || saved) && (!mail.opened || mail.opened === revision) && this.replies.messageIn(row.draft) === revision) {
              mail.base = row.version;
              mail.draft = row.draft;
              mail.opened = revision;
            }
          }
          await this.drafts.forOutbox(mail);
          if (connected !== this.revision) throw new Refusal("Check your mailbox before sending");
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
        const draft = await this.standalone.save(this.replies, this.writer(route, false, undefined, undefined, mail), mail, route.id);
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
        const mailboxRevision = this.revision;
        const target = message.draft;
        const opened = typeof target === "string" ? message.opened : target?.opened;
        const draft = typeof target === "string" ? target : target?.id;
        if (!gmailId(draft) || (typeof target !== "string" && !gmailId(target?.opened))) throw new Refusal("That draft is gone");
        const route = await this.route(message.account);
        const mailbox = await sha256(route.id);
        const check = new Refusal("Open the conversation again and check your draft before discarding it.");
        const thread = this.replies.threadOf(mailbox, draft), prior = this.replies.messageIn(draft);
        const run = this.reader(route);
        let text: string | undefined, native: { thread: string; id: string } | undefined;
        if (thread) {
          const saved = this.replies.find(mailbox, thread), first = saved?.revisions?.[0];
          if (!saved || saved.state === "saving" || !first?.id || ((opened !== undefined || first.updated) && opened !== first.id)) throw check;
          const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, true), draftIds(run)]).catch(() => { throw check; });
          const raw = messages.find((one) => messageId(one) === first.id && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
          if (!raw || ids.get(first.id) !== draft || !this.replies.tracked(saved, unsentDraft(raw))
            || this.replies.find(mailbox, thread)?.version !== saved.version
            || this.outbox.items().some((one) => one.key === saved.composer && (one.state === "held" || one.state === "sending"))) throw check;
        } else {
          const ids = await draftIds(run).catch(() => { throw check; });
          const revision = [...ids].find(([, id]) => id === draft)?.[0];
          if (!revision && this.replies.ended(draft)) return send({ type: "ok", id });
          if (!revision || opened !== revision) throw check;
          const body = await mailBody(run, revision).catch(() => { throw check; });
          if (body.draft === undefined || body.clipped || body.labels.includes("TRASH")) throw check;
          text = body.text;
          const linked = this.replies.revisionThread(mailbox, draft, revision);
          if (linked && opened === revision) native = { thread: linked, id: revision };
          if (this.replies.threadOf(mailbox, draft)
            || (linked && this.outbox.items().some((one) => one.account === route.key && one.thread === linked && (one.state === "held" || one.state === "sending")))) throw check;
        }
        const settle = this.replies.discarding(mailbox, draft, (key) => this.outbox.items().some((item) => item.key === key), native);
        try {
          await this.deleteDraft(route, draft, () => {
            if (mailboxRevision !== this.revision || this.outbox.approved(route.key, draft)
              || prior !== this.replies.messageIn(draft) || (!thread && this.replies.threadOf(mailbox, draft))) throw check;
          });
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
