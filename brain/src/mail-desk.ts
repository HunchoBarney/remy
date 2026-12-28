import type OpenAI from "openai";
import { type AccountRoute, ComposioError, connectionKey, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { type ReplySession, REVIEW_REPLY, UPDATE_REPLY } from "./reply-checks.ts";
import { sha256 } from "./homes.ts";
import { limitReply, transient } from "./keys.ts";
import { type MailAnswer, type MailCompose, type MailFile, type MailMessage, type MailOut, type MailRequest, type MailView, CHECK_REPLACEMENT, CHECK_REPLY, OVER_ERROR } from "./mail-contract.ts";
import { mailHelp, type MailStyle, mailStyle } from "./mail-help.ts";
import { type ApprovedDraft, MailOutbox, topic } from "./mail-outbox.ts";
import type { Judged } from "./mail-judge.ts";
import { carries, draftBody, draftMade, type Drafts, draftIds, gmailId, mailAccount, mailBody, mailFile, mailPage, type MailRun, mailThread, mailWords, messageId, onlyTo, plainDraft, readableDraft, sentWords, type Sorter, threadMessages, unseen } from "./mail-read.ts";
import { changeOf, changeThread, checkDraft, checkedFiles, composeOf, deliver, draftEvidence, fileEvidence, fileOf, FILES_MAX, saveDraft, saveDraftCopy, sentCopy, type WrittenDraft } from "./mail-send.ts";
import { type MailSent, mailSent, mailSort, sortedView } from "./mail-sort.ts";
import type { Sql } from "./memory.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { AGENT_DRAFT, isOver, sameReceipt, type SavedReply, SavedReplies, TEXT_MAX, unchanged } from "./saved-replies.ts";

function sameRecipients(mail: MailCompose, body: MailMessage) {
  return (["to", "cc", "bcc"] as const).every((field) => {
    const people = mail[field] ?? [], previous = body[field] ?? [];
    return previous.length === people.length && previous.every(({ email }, i) => email.toLowerCase() === people[i].toLowerCase());
  });
}

function checkUploadEdit(mail: MailCompose, body: MailMessage, messages: Awaited<ReturnType<typeof threadMessages>>) {
  if (!body.files.length || (!mail.shown && sameRecipients(mail, body))) return;
  const delivered = messages.filter((one) => !gmailLabels(one).has("DRAFT"));
  if (!delivered.length || messages.some((one) => !Array.isArray(one.labelIds)) ||
      delivered.some((one) => !mail.shown?.includes(messageId(one)!))) throw new Refusal(CHECK_REPLY);
}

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
export const mailLooks = (message: { type: string }) => isMailRead(message) || ["mail.outbox", "mail.outbox.item", "mail.help"].includes(message.type);
const isMailRead = (message: { type: string }): message is MailRead => (MAIL_READS as readonly string[]).includes(message.type);

interface Mailboxes {
  activeAccounts(signal?: AbortSignal): Promise<AccountRoute[]>;
  execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: AccountRoute): Promise<unknown>;
  upload(tool: string, file: { app: string; name: string; mime: string; md5: string }): Promise<{ key: string; url: string; headers?: Record<string, string> }>;
}
export interface MailHost {
  replies?: SavedReplies;
  homeReply?(id: string): { title: string; from?: { handle?: string }; ref?: { thread?: string } } | undefined;
  apps(): Promise<Mailboxes | undefined>;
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
  /** The Gmail draft each message he's writing was last saved as, and whether with files, so saves of one message follow each other. */
  private readonly drafts = new Map<string, { account: string; thread?: string; saving: ReturnType<typeof saveDraftCopy>; files: boolean | Promise<string[]>; saved?: ApprovedDraft; issued?: string[] }>();
  private readonly creating = new Map<string, { saving: ReturnType<typeof saveDraftCopy>; files: boolean }>();
  /** Drafts being deleted, by mailbox: what he saves meanwhile goes in a new one. */
  private readonly retired = new Set<string>();
  /** Whom he has written to lately and when, by mailbox. Never stored. */
  private readonly sent = new Map<string, { at: number; read: Promise<MailSent | undefined> }>();
  /** What Remy is making from a conversation, by its mailbox. Removing that mailbox ends it, also while it waits for a place. */
  private readonly helping = new Map<AbortController, string>();
  readonly outbox: MailOutbox;
  private readonly replies: SavedReplies;

  constructor(private readonly host: MailHost) {
    this.replies = host.replies ?? new SavedReplies(host.sql);
    this.outbox = new MailOutbox(host.sql, {
      deliver: (mail, written, approved) => this.deliver(mail, written, approved),
      pendingHome: (mail) => this.pendingHome(mail),
      sent: async (mail, since, pressed, written) => {
        const route = await this.route(mail.account);
        const found = await sentCopy(this.reader(route), mail, since, pressed, written).catch(async (error) => {
          await this.overlapsHome(route, mail);
          throw error;
        });
        if (await this.overlapsHome(route, mail, found?.thread)) throw new Refusal("Gmail didn't say which message went");
        return found;
      },
      gone: async (mail, approved) => {
        if (mail.thread && !mail.forward) this.host.replied?.();
        const files = approved && this.acknowledged(mail, approved)?.files;
        this.drafts.delete(mail.key);
        if (!approved) return;
        try {
          await this.retire(mail, approved, files);
        } catch (error) {
          await this.failed("mail.draft.discard", error);
        }
      },
      unclear: unknownOutcome,
      reason: mailFailure,
      changed: (ended) => { const items = this.outbox.items(); host.push(items, items.find((item) => item.key === ended)); },
      wake: (due) => host.wake(due),
    }, undefined, host.recheckMs);
  }

  /** Gmail was disconnected, or one mailbox of it was: forget which there are, and send nothing more from it. */
  async removed(key?: string): Promise<void> {
    const kept = await this.host.storage.get<{ routes: Route[] }>(MAIL_ROUTES);
    for (const [id, entry] of this.drafts) if (!key || key === entry.account) this.drafts.delete(id);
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
  private reader(route: Route): MailRun {
    const revision = this.revision;
    return async (tool, args, signal) => {
      const apps = await this.host.apps();
      if (!apps) throw new Refusal("Cloud apps aren't available");
      const deadline = AbortSignal.timeout(this.host.readMs ?? READ_MS);
      const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const read = () => apps.execute(tool, args, abort, { app: route.app, id: route.id });
      const data = await read().catch(async (error) => {
        if (!again(error)) throw error;
        await waits(RETRY_MS);
        return read();
      });
      if (revision !== this.revision) await this.route(route.key);
      return data;
    };
  }

  /** One write to a mailbox, never tried again here: whoever asked decides what an unclear answer means. */
  private writer(route: Route, agent = false): MailRun {
    return async (tool, args) => {
      const apps = await this.host.apps();
      if (!apps) throw new Refusal("Cloud apps aren't available");
      const data = await apps.execute(tool, args, undefined, { app: route.app, id: route.id });
      const made = tool === "GMAIL_CREATE_EMAIL_DRAFT" || tool === "GMAIL_UPDATE_DRAFT" ? draftMade(data) : undefined;
      if (made) this.replies.made(made.draft, made.message, agent ? "agent" : "saved");
      else if (tool === "GMAIL_UPDATE_DRAFT" && typeof args.draft_id === "string") this.replies.untrack(args.draft_id);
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

  private async pendingHome(mail: MailCompose) {
    if (!this.host.homeReply) return;
    const mailbox = await sha256((await this.route(mail.account)).id);
    let found: { at: number; disputed: boolean } | undefined;
    for (const row of this.host.sql.exec("SELECT item, at, text, disputed FROM feed_unsure WHERE item GLOB ?", `gmail:${mailbox}:*`).toArray()) {
      if (!sameReceipt(row.text, mail.text)) continue;
      const source = this.host.homeReply(String(row.item));
      if (source?.ref?.thread && source.ref.thread !== mail.thread) continue;
      if (source?.from?.handle && source.from.handle.toLowerCase() !== mail.to[0].toLowerCase()) continue;
      const at = Number(row.at);
      found = { at: Math.max(found?.at ?? at, at), disputed: !!(found || row.disputed || !source?.ref?.thread || !source.from?.handle) };
    }
    return found;
  }

  private async overlapsHome(route: Route, mail: MailCompose, thread?: string) {
    if (mail.thread || mail.forward || mail.files?.length || mail.draft_files || mail.to.length !== 1 || mail.cc?.length || mail.bcc?.length) return false;
    const mailbox = await sha256(route.id);
    const targets = new Set<string>(thread ? [thread] : []);
    let disputed = false;
    for (const row of this.host.sql.exec("SELECT item, text FROM feed_unsure WHERE item GLOB ?", `gmail:${mailbox}:*`).toArray()) {
      if (!sameReceipt(row.text, mail.text)) continue;
      const source = this.host.homeReply?.(String(row.item));
      if (source?.from?.handle && source.from.handle.toLowerCase() !== mail.to[0].toLowerCase()) continue;
      const conversation = source?.ref?.thread;
      if (thread && conversation ? thread !== conversation : source && source.title.length < 200 && topic(source.title) !== topic(mail.subject)) continue;
      if (conversation) targets.add(conversation);
      this.host.sql.exec("UPDATE feed_unsure SET disputed = 1 WHERE item = ?", String(row.item));
      disputed = true;
    }
    for (const target of targets) this.outbox.unsureFromHome(mail.account, target, mail.to[0], mail.text)?.dispute();
    return disputed;
  }

  private async deliver(mail: MailCompose, written: (draft: WrittenDraft) => void, approved?: ApprovedDraft): Promise<string | undefined> {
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
    const draft = mail.draft ?? approved?.draft;
    if (draft && !mail.draft_files && (mail.opened || mail.base !== undefined || !this.replies.ended(draft))) {
      const body = await checkDraft(this.reader(route), draft, mail.opened ?? approved?.revision);
      if (thread && body) {
        await this.checkUploads(mail, draft, body);
      }
    }
    const revision = mail.opened ?? approved?.revision;
    if (!mail.draft_files && thread && draft && revision && (shown || seen)) {
      const his = seen ? undefined : { after: "you opened this", replacing: true };
      const held = await unseen(this.reader(route), thread, seen ?? shown, undefined, his, undefined, revision);
      if (held) throw new Refusal(held.why);
    }
    if (thread && draft && !mail.draft_files && mail.base !== undefined) {
      const row = this.replies.find(await sha256(route.id), thread);
      if (row?.version !== mail.base || (row.draft !== draft && row.state !== "native")) {
        throw new Refusal("You changed this draft somewhere else. Open it again before sending");
      }
    }
    if (mail.draft_files && thread && mail.draft) {
      const saved = this.replies.find(await sha256(route.id), thread);
      if (saved?.draft === mail.draft && (saved.state !== "saved" || !saved.tracked || saved.tracked !== mail.opened || (mail.base !== undefined && mail.base !== saved.version))) {
        throw new Refusal("You changed this draft somewhere else. Open it again to check its files, then send");
      }
    }
    const sent = await deliver(this.writer(route), mail, timeZone, this.reader(route), written).finally(() => this.sent.delete(mail.account));
    await this.overlapsHome(route, mail, sent).catch((error) => this.failed("mail.send", error));
    return sent;
  }

  private later(work: Promise<unknown>): void {
    if (this.host.later) this.host.later(work);
    else void work.catch(() => {});
  }

  private approval(mail: MailCompose): ApprovedDraft | undefined {
    const held = this.drafts.get(mail.key);
    const own = held?.account === mail.account && held.thread === mail.thread ? held.saved : undefined;
    const draft = mail.draft ?? (mail.thread ? own?.draft : undefined);
    const revision = this.replies.messageIn(draft) ?? (own?.draft === draft ? own?.revision : undefined);
    if (!draft || !revision || mail.forward || (mail.opened && mail.opened !== revision)) return;
    if (own?.draft === draft && own.revision !== revision && !mail.opened) return;
    if (!(own?.draft === draft && own.revision === revision) && !(mail.draft && (mail.base !== undefined || mail.opened))) return;
    return { draft, revision };
  }

  private acknowledged(mail: MailCompose, { draft, revision }: ApprovedDraft) {
    const own = this.drafts.get(mail.key);
    if (own?.account === mail.account && own.thread === mail.thread && own.saved?.draft === draft && own.saved.revision === revision) return own;
  }

  private async retire(mail: MailCompose, { draft, revision, version }: ApprovedDraft, files?: boolean | Promise<string[]>): Promise<void> {
    const { account, thread = "" } = mail;
    const route = await this.route(account), mailbox = await sha256(route.id);
    if (!mail.draft_files) {
      const body = await checkDraft(this.reader(route), draft, revision);
      const count = files === false ? 0 : files && typeof files !== "boolean" ? (await files).length : mail.files?.length ?? 0;
      if (!body || body.inline || body.files.length !== count) return;
      if (!sameRecipients(mail, body)) return;
      if (this.replies.messageIn(draft) !== revision) return;
      const current = thread && this.replies.find(mailbox, thread);
      if (current && (current.state === "native" || (current.draft === draft && (current.state !== "saved" || current.version !== version)))) return;
      await this.deleteDraft(route, draft);
    }
    const row = thread ? this.replies.find(mailbox, thread) : undefined;
    if (row && row.draft === draft && row.version === version && row.state === "saved") {
      this.replies.end(mailbox, thread, row, mail);
      this.replies.deleted(draft);
      this.host.over?.(account, thread, { draft, ...(row.composer && !row.composer.startsWith(AGENT_DRAFT) && { key: row.composer }) });
    } else if (!row || row.draft !== draft) {
      this.replies.went(mailbox, mail, draft);
      this.host.over?.(account, thread, { draft });
    }
  }

  private uploads(mail: MailCompose) {
    return Promise.all((mail.files ?? []).map((file) => sha256(JSON.stringify(file))));
  }

  private uploadSource(account: string, thread: string | undefined, draft: string, opened: string) {
    return [...this.drafts.values()].find((entry) => entry.account === account && entry.thread === thread &&
      entry.saved && entry.saved.draft === draft && entry.saved.revision === opened);
  }

  private async checkUploads(mail: MailCompose, draft: string, body: MailMessage, carriesFiles = !!body.files.length) {
    if (mail.draft_files) return void await checkedFiles(mail, body);
    if (body.inline) throw new Refusal("Open this draft again to check its files");
    const entry = this.uploadSource(mail.account, mail.thread, draft, body.id), original = entry?.files;
    if (!original && !carriesFiles) return;
    if (carriesFiles && original && typeof original !== "boolean" && mail.files) {
      const before = await original, now = await this.uploads(mail);
      if (body.files.length === before.length && new Set(before).size === before.length && new Set(now).size === now.length &&
          (before.every((one) => now.includes(one)) || now.every((one) => before.includes(one) || entry?.issued?.includes(one)))) return;
    }
    throw new Refusal("Open this draft again to check its files");
  }

  private async replyFiles(run: MailRun, thread: string, mail: MailCompose, revision: string, before?: MailMessage) {
    const messages = await threadMessages(run, thread, undefined, true);
    const current = messages.find((one) => messageId(one) === revision);
    await checkedFiles(mail, current && draftBody(current));
    if (before) checkUploadEdit(mail, before, messages);
  }

  private saveDraft(run: MailRun, mail: MailCompose, checked = false, read?: MailRun) {
    const files = Boolean(mail.files?.length || mail.draft_files);
    const prior = this.drafts.get(mail.key);
    const kept = checked ? undefined : prior;
    // Gmail keeps a draft's files when it's saved without any, so once he has removed them all Mail asks for a new one.
    const earlier = kept?.account === mail.account && kept.thread === mail.thread && !(kept.files && !files && !mail.draft) ? kept.saving : undefined;
    const saving = (async () => {
      const previous = earlier && await earlier.catch(() => undefined);
      let draft = this.free(mail, previous?.draft ?? mail.draft);
      if (read && draft && !mail.thread) {
        const opened = previous ? previous.revision : mail.opened;
        const body = await checkDraft(read, draft, opened, !mail.draft_files);
        if (!body) draft = undefined;
        else if (mail.draft_files) await checkedFiles(mail, body);
      }
      if (mail.draft_files && !draft) throw new Refusal(FILES_GONE);
      const copy = await saveDraftCopy(run, { ...mail, draft }).catch((error) => {
        if (!draft || !(error instanceof ComposioError) || error.status !== 404) throw error;
        if (mail.draft_files) throw new Refusal(FILES_GONE);
        return saveDraftCopy(run, { ...mail, draft: undefined });
      });
      if (read && mail.thread && mail.draft_files) {
        if (copy.draft !== draft || !copy.revision) throw new Refusal(FILES_GONE);
        await checkedFiles(mail, await checkDraft(read, copy.draft, copy.revision));
        await this.replyFiles(read, mail.thread, mail, copy.revision);
      }
      return copy;
    })();
    this.drafts.set(mail.key, { account: mail.account, thread: mail.thread, saving, files: mail.thread && mail.files?.length ? this.uploads(mail) : files });
    void saving.then(({ draft, revision }) => {
      const entry = this.drafts.get(mail.key);
      if (entry?.saving === saving && revision) entry.saved = { draft, revision };
    }, (error) => {
      if (error instanceof ComposioError && error.status === 429 && mail.draft && mail.opened && prior?.account === mail.account &&
          prior.thread === mail.thread && prior.saved?.draft === mail.draft && prior.saved.revision === mail.opened &&
          this.drafts.get(mail.key)?.saving === saving) this.drafts.set(mail.key, prior);
    });
    if (this.drafts.size > 50) this.drafts.delete(this.drafts.keys().next().value!);
    return saving;
  }

  /** The draft to save this message in, or none when that one is going: with another message he sent, or deleted. */
  private free(mail: MailCompose, draft = mail.draft): string | undefined {
    return draft && !this.replies.ended(draft) && !this.retired.has(`${mail.account}:${draft}`) && !this.outbox.claims(mail.account, draft, mail.key) ? draft : undefined;
  }

  /** Deletes the Gmail draft of a reply that is over. Answers with what Mail has to let go of. */
  async over(account: string, thread: string, over: SavedReply, pickedTo?: string): Promise<Over> {
    if (over.state === "native" && pickedTo) await this.retireNative(account, thread, over, pickedTo);
    const kept = await this.bury(account, thread);
    const why = over.draft && kept.get(over.draft);
    return { ...(over.draft && !why ? { draft: over.draft } : {}), ...(over.composer && !over.composer.startsWith(AGENT_DRAFT) && why !== "filed" ? { key: over.composer } : {}) };
  }

  /** Deletes the Gmail drafts of the replies here that are over, but none he has changed or put files in since: answers which those are. */
  private async bury(account: string, thread: string): Promise<Map<string, "changed" | "filed">> {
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
          return id && id !== his ? [{ id, raw, text: raw.messageText ?? raw.preview?.body }] : [];
        });
        for (const one of this.replies.over(mailbox, thread)) {
          const its = drafts.filter(({ id }) => id === one.draft);
          let how: "gone" | "changed" | "filed" = "gone";
          for (const { id, raw, text } of its) {
            const revision = this.replies.messageIn(id);
            const same = revision && messageId(raw) === revision && one.copies.some((copy) => unchanged(text, copy)) && (!one.to || onlyTo(raw, one.to));
            if (same && readableDraft(raw) && !carries(raw)) await this.deleteDraft(route, id);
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
      const hidden = drafts.map(({ id, text, message }) => !(id && id === before?.draft) && over.some((one) => this.replies.messageIn(one.draft) === message && isOver(one, id, text)));
      if (over.length) this.later(this.bury(route.key, thread));
      this.replies.seen(mailbox, thread, drafts.filter((_, i) => !hidden[i]).map(({ message, text }) => ({ id: message, text })), since);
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

  private async nativeDraft(route: Route, thread: string, saved: SavedReply, replacement?: string, opened?: string, kept?: MailMessage) {
    if (!saved.revision || saved.copies[0].length > TEXT_MAX || (unchanged(saved.copies[0], "") && (saved.copies[0] !== "" || opened !== saved.revision))) return;
    const run = this.reader(route);
    const ids = await draftIds(run), messages = await threadMessages(run, thread, undefined, true);
    const drafts = messages.filter((one) => gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH") && !(replacement && ids.get(messageId(one)!) === replacement));
    const raw = drafts.length === 1 && drafts[0];
    const draft = ids.get(saved.revision);
    if (!raw || !draft || messageId(raw) !== saved.revision) return;
    const words = saved.copies[0];
    if (!kept) return plainDraft(raw, words) ? { raw, draft, messages } : undefined;
    const current = draftBody(raw), files = fileEvidence(kept, "DRAFT");
    if (files && kept.id === saved.revision && kept.text === words && !kept.html && raw.messageText === words &&
        current && current.text === words && !current.html && JSON.stringify(fileEvidence(current, "DRAFT")) === JSON.stringify(files)) return { raw, draft, messages };
  }

  private async retireNative(account: string, thread: string, saved: SavedReply, to: string, draft?: string, replacement?: string): Promise<void> {
    try {
      const route = await this.route(account);
      const now = await this.nativeDraft(route, thread, saved, replacement);
      if (now && (!draft || now.draft === draft) && onlyTo(now.raw, to)) await this.deleteDraft(route, now.draft);
    } catch (error) {
      await this.failed("mail.draft.discard", error);
    }
  }

  /**
   * Saves a reply where Home finds it too, from before Gmail is asked: what he wrote before it is old from then on. There
   * is one for a conversation, so with `base` it takes the place of that version, and of no other.
   */
  private async saveReply(route: Route, thread: string, given: MailCompose, base?: number, opened?: string, kept?: MailMessage): Promise<Omit<Extract<MailAnswer, { type: "mail.draft" }>, "type" | "id">> {
    const mailbox = await sha256(route.id);
    const over = this.replies.overAs(mailbox, given);
    if (over) throw new Refusal(OVER_ERROR[over]);
    const his = this.replies.find(mailbox, thread);
    let replace: (() => ReturnType<typeof saveDraftCopy>) | undefined;
    if (!given.draft && opened && base === undefined && !given.files?.length) {
      const prior = [...this.drafts].find(([, entry]) => entry.account === route.key && entry.thread === thread &&
        entry.saved?.revision === opened && entry.files && typeof entry.files !== "boolean");
      if (!prior?.[1].saved) throw new Refusal("Open this draft again to check its files");
      const [key, entry] = prior, source = prior[1].saved;
      const body = await checkDraft(this.reader(route), source.draft, opened);
      if (!body || body.inline || !body.files.length) {
        throw new Refusal("Open this draft again to check its files");
      }
      await this.checkUploads({ ...given, files: [] }, source.draft, body);
      if (given.shown || !sameRecipients(given, body)) {
        const messages = await threadMessages(this.reader(route), thread, undefined, true);
        if (!messages.some((one) => messageId(one) === opened && readableDraft(one))) throw new Refusal(CHECK_REPLY);
        checkUploadEdit(given, body, messages);
      }
      if (this.replies.find(mailbox, thread)?.version !== his?.version) throw new Refusal("Open this draft again before changing it");
      replace = async () => {
        if (this.drafts.get(key) !== entry) throw new Refusal("Open this draft again before changing it");
        const pending = { ...entry, saved: undefined };
        if (key !== given.key) this.drafts.set(key, pending);
        const saving = this.saveDraft(this.writer(route), given, true);
        try {
          const copy = await saving;
          if (!copy.revision || copy.revision === opened || copy.draft === source.draft) throw new Refusal(CHECK_REPLACEMENT);
          return copy;
        } catch (error) {
          if (error instanceof ComposioError && error.status === 429 && this.drafts.get(given.key)?.saving === saving &&
              (key === given.key || this.drafts.get(key) === pending)) this.drafts.set(key, entry);
          throw error;
        } finally {
          if (this.drafts.get(key) === pending) this.drafts.delete(key);
        }
      };
      if (his?.draft !== source.draft) return replace();
    }
    const previous = this.drafts.get(given.key);
    if (base === undefined && !given.draft && !given.files?.length && his?.draft && previous?.files && previous.account === route.key &&
        previous.thread === thread && previous.saved && previous.saved.draft !== his.draft) {
      return this.saveDraft(this.writer(route), given, true);
    }
    // Another of the drafts he has in this conversation, not the one kept here.
    const multiple = his?.state === "native" && his.copies.length > 1;
    if (base === undefined && given.draft && (multiple || (his?.draft && his.draft !== given.draft && his.composer !== given.key)) && !this.replies.ended(given.draft)) {
      const run = this.reader(route);
      const body = await checkDraft(run, given.draft, opened);
      if (body) await this.checkUploads(given, given.draft, body);
      if (kept) await this.replyFiles(run, thread, given, kept.id, kept);
      else if (multiple || (body?.files.length && given.files?.length)) {
        const messages = await threadMessages(run, thread, undefined, true);
        if (!messages.some((one) => messageId(one) === opened && readableDraft(one))) throw new Refusal("Open this draft again before changing it");
        if (body) checkUploadEdit(given, body, messages);
      }
      if (this.replies.find(mailbox, thread)?.version !== his.version) throw new Refusal("Open this draft again before changing it");
      return this.saveDraft(this.writer(route), given, true, kept ? run : undefined);
    }
    const before = base === undefined ? undefined : his;
    // One he pressed Send on is a message in the outbox by now, and these words come after it.
    const other = before && before.composer !== given.key && !this.outbox.items().some((item) => item.key === before.composer) ? before : undefined;
    if (other && other.version !== base) return { draft: other.draft ?? "", changed: { version: other.version, ...(other.text && other.to === given.to[0]?.toLowerCase() ? { text: other.text } : {}) } };
    const unverified = "Couldn't verify the draft in Gmail. Finish or delete it there first.";
    if (his?.state === "saving" && his.draft && this.free(given, his.draft) && (given.draft === his.draft || base !== undefined)) throw new Refusal("Mail is still saving your reply. Try again in a moment.");
    const hidden = his && ((his.state === "saved" && (!his.text || his.to !== given.to[0]?.toLowerCase())) || (his.state === "failed" && !!his.draft));
    if (hidden && (base !== undefined || given.draft === his.draft)) {
      if (!opened || opened !== this.replies.messageIn(his.draft) || given.draft !== his.draft || base !== his.version) {
        throw new Refusal("Your unsent reply may include other recipients or files. Review it in Mail first.");
      }
    }
    const target = other ?? (his?.composer === given.key ? his : undefined);
    const reuse = !hidden && target?.draft && target.text && !given.draft && !given.files?.length;
    const mail = reuse ? { ...given, draft: target.draft } : given;
    let native: string | undefined;
    if (his?.state === "native" && (given.draft || (other && his.copies.length === 1))) {
      const current = await this.nativeDraft(route, thread, his, undefined, given.draft ? opened : undefined, kept).catch(() => undefined);
      if (!current || this.replies.find(mailbox, thread)?.version !== his.version ||
          (given.draft && (given.draft !== current.draft || base !== his.version || opened !== his.revision))) throw new Refusal(unverified);
      if (!given.draft && !onlyTo(current.raw, null)) {
        throw new Refusal("Your unsent reply has other recipients. Review it in Mail first.");
      }
      if (kept) checkUploadEdit(given, kept, current.messages);
      native = current.draft;
    } else if (mail.draft && this.free(mail) && his?.draft !== mail.draft && base === undefined) {
      const body = await checkDraft(this.reader(route), mail.draft, opened);
      if (body) {
        await this.checkUploads(mail, mail.draft, body);
        if (body.files.length && mail.files?.length) checkUploadEdit(mail, body, await threadMessages(this.reader(route), thread, undefined, true));
      }
      if (kept) await this.replyFiles(this.reader(route), thread, mail, kept.id, kept);
    } else if (mail.draft && this.free(mail) && (base !== undefined || his?.draft === mail.draft)) {
      const revision = this.replies.messageIn(mail.draft);
      if (!revision || his?.draft !== mail.draft || (base !== undefined && his.version !== base) ||
          (opened !== undefined ? opened !== revision : base === undefined && his.composer !== mail.key)) throw new Refusal(unverified);
      const run = this.reader(route);
      const refuse = () => { throw new Refusal(unverified); };
      const ids = await draftIds(run).catch(refuse), messages = await threadMessages(run, thread, undefined, true).catch(refuse);
      const current = messages.find((one) => messageId(one) === revision), body = current && draftBody(current);
      if (current && body) {
        await this.checkUploads(mail, mail.draft, body, carries(current));
        checkUploadEdit(mail, body, messages);
      }
      if (!body || ids.get(revision) !== mail.draft ||
          this.replies.find(mailbox, thread)?.version !== his.version || this.replies.messageIn(mail.draft) !== revision) throw new Refusal(unverified);
    }
    const previousRow = mail.draft && his?.draft === mail.draft && his.state === "saved" && this.replies.row(mailbox, thread);
    let row = (other || hidden) && this.replies.row(mailbox, thread);
    const version = this.replies.saving(mailbox, thread, { ...mail, draft: this.free(mail) });
    let draft: string | undefined, revision: string | undefined;
    try {
      const save = replace ?? (() => this.saveDraft(this.writer(route, mail.key.startsWith(AGENT_DRAFT)), mail, hidden || !!mail.draft || base !== undefined || his?.state === "native", kept ? this.reader(route) : undefined));
      ({ draft, revision } = await save());
    } catch (error) {
      if (previousRow && error instanceof ComposioError && error.status === 429) row = previousRow;
      throw error;
    } finally {
      // Until Gmail has this one, the other is still his, so trying again takes its place then.
      if (row && !draft) this.replies.restore(row, version, mail.draft && mail.draft === other?.draft ? mail.text : undefined);
      else this.replies.saved(mailbox, thread, version, draft, mail.text);
      this.host.saved?.();
    }
    if (other && other.draft !== draft && !(other.state === "native" && given.draft) && (native || !other.copies.some((copy) => unchanged(copy, mail.text)))) {
      this.replies.end(mailbox, thread, other, mail);
      if (native && mail.to.length === 1) this.later(this.retireNative(route.key, thread, other, mail.to[0].toLowerCase(), native, draft));
      else this.later(this.bury(route.key, thread));
    }
    return { draft, version, revision };
  }

  /** Leaves an agent's reply in his Drafts as the conversation's one draft. One he began himself stays instead. */
  async saveForAgent(account: string, mail: MailCompose, drafts: string[]): Promise<void> {
    const route = await this.route(account);
    if (!mail.thread) return void await saveDraft(this.writer(route), mail);
    const mailbox = await sha256(route.id);
    this.replies.seen(mailbox, mail.thread, drafts, Date.now());
    const his = this.replies.find(mailbox, mail.thread);
    if (his && !his.composer?.startsWith(AGENT_DRAFT)) throw new Refusal("He has already begun his own reply there, and it stays. Give him your words instead.");
    await this.saveReply(route, mail.thread, { ...mail, key: AGENT_DRAFT + mail.key }, his?.version ?? 0);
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

  async handle(message: MailRequest, send: Answer, mind?: MailMind, session?: ReplySession): Promise<void> {
    try {
      if (isMailRead(message)) await this.read(message, send);
      else if (message.type === "mail.help") send({ type: "mail.help", id: message.id, ...await this.help(message, mind) });
      else await this.write(message, send, session);
    } catch (error) {
      send({ type: "error", id: message.id, error: await this.failed(message.type, error) });
    } finally {
      if (message.type === "mail.commit") session?.abandon(message.permit);
    }
  }

  private async read(message: MailRead, send: (answer: MailAnswer) => void): Promise<void> {
    const { id } = message;
    switch (message.type) {
      case "mail.accounts": {
        const accounts = await Promise.all((await this.accounts()).map((route) => this.from(route, (run) => mailAccount(run, route.key))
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
        for (const [key, entry] of this.drafts) {
          if (entry.account !== route.key || !entry.saved || entry.files === true) continue;
          if (entry.thread ? entry.thread !== thread.id : thread.seen?.length !== 0) continue;
          const { draft, revision } = entry.saved;
          const source = thread.messages.find((one) => one.draft === draft && one.id === revision);
          if (!source) continue;
          if (entry.files !== false) source.upload_key = key;
          else if (!source.more && !source.inline && !source.files.length && !source.hidden && !source.clipped && source.text !== undefined && !source.labels.includes("TRASH")) {
            if (entry.thread) source.plain_key = key;
            else if (!this.outbox.hasKey(key)) source.standalone_key = key;
          }
        }
        return send({ type: "mail.thread", id, thread });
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

  private async write(message: Exclude<MailRequest, MailRead | { type: "mail.help" }>, send: (answer: MailAnswer) => void, session?: ReplySession): Promise<void> {
    const { id } = message;
    const outbox = (keys?: unknown, writing?: unknown) => send({ type: "mail.outbox", id, items: this.outbox.items(), ...(keys ? { spent: this.outbox.spent(keys) } : {}),
      ...(Array.isArray(writing) ? { over: writing.slice(0, WRITING_MAX).filter((one) => typeof one === "string" && this.replies.ended(one)) } : {}) });
    switch (message.type) {
      case "mail.change": {
        const change = changeOf(message.change);
        const threads = [...new Set(Array.isArray(message.threads) ? message.threads : [])];
        if (!threads.length || threads.length > CHANGES_MAX || !threads.every(gmailId)) throw new Refusal(threads.length > CHANGES_MAX ? `Change up to ${CHANGES_MAX} at a time` : "Those conversations are gone");
        const run = this.reader(await this.route(message.account));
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
      }
      case "mail.prepare":
      case "mail.commit":
      case "mail.send": {
        const mail = composeOf(message.compose);
        const reply = mail.thread && !mail.forward;
        if (message.type === "mail.send" && session && reply) throw new Refusal(UPDATE_REPLY);
        const older = this.outbox.olderReply(message.compose);
        if (older && (message.type === "mail.send" || message.retry !== true)) throw new Refusal(REVIEW_REPLY);
        if (message.type !== "mail.send" && (!reply || !session || (!older && !(mail.seen ?? mail.shown)?.length))) throw new Refusal(REVIEW_REPLY);
        if (mail.draft_files && message.compose.draft_evidence !== undefined) mail.draft_evidence = await draftEvidence(mail, message.compose.draft_evidence);
        let routes = this.revision;
        const route = await this.route(mail.account);
        const mailbox = await sha256(route.id);
        let replacement: string | undefined;
        if (message.type === "mail.prepare" && message.resume === true && this.outbox.undone(mail.key, mail.account)) {
          if (message.retry || this.replies.overAs(mailbox, mail)) throw new Refusal(REVIEW_REPLY);
          replacement = await sha256(JSON.stringify(["undo", mail.account, mail.key]));
          if (!this.outbox.undone(mail.key, mail.account) || this.outbox.hasKey(replacement) || this.replies.ended(replacement)) throw new Refusal(REVIEW_REPLY);
          mail.key = replacement;
        }
        let approved = this.approval(mail);
        const revision = () => {
          const row = mail.thread ? this.replies.find(mailbox, mail.thread) : undefined;
          return [mailbox, row?.version, row?.tracked, row?.draft, row?.state, row?.tried, this.replies.messageIn(mail.draft)];
        };
        const checked = JSON.stringify(revision());
        const words = ["mail", replacement ? { ...message.compose, key: replacement } : message.compose, message.hold, message.type !== "mail.send" && message.retry === true, checked, older?.stamp];
        if (message.type === "mail.prepare") {
          const scopes = [mail.account + ":" + mail.thread, "key:" + mail.key];
          if (replacement) scopes.push("key:" + message.compose.key);
          const permit = session!.prepare(scopes, words);
          return send({ type: "mail.ready", id, permit, ...(replacement && { replacement }) });
        }
        const over = this.replies.overAs(mailbox, mail);
        if (over && !(over === "sent" && this.outbox.knows(mail))) throw new Refusal(OVER_ERROR[over]);
        if (approved && mail.thread) {
          const row = this.replies.find(mailbox, mail.thread);
          if (row?.state !== "saved" || !row.draft) approved = undefined;
          else if (row.draft !== approved.draft) {
            if (mail.base !== undefined || mail.draft !== approved.draft || mail.opened !== approved.revision ||
                !this.acknowledged(mail, approved) || this.replies.messageIn(approved.draft) !== approved.revision) approved = undefined;
          } else if ((mail.base === undefined ? row.composer !== mail.key : mail.base !== row.version) ||
              (row.tracked && row.tracked !== approved.revision)) approved = undefined;
          else approved.version = row.version;
        }
        const repeated = over === "sent" && !!mail.draft && this.replies.ended(mail.draft) && this.replies.ended(mail.key) &&
          (!mail.opened || this.replies.messageIn(mail.draft) === mail.opened);
        if (message.type === "mail.commit") {
          const check = await session!.take(message.permit, words);
          try {
            const proven = older && await older.proof();
            while (routes !== this.revision) {
              routes = this.revision;
              if (!check.valid() || (await this.route(mail.account)).id !== route.id) throw new Refusal(REVIEW_REPLY);
            }
            if (!check.valid() || checked !== JSON.stringify(revision())) throw new Refusal(REVIEW_REPLY);
            const waiting = this.outbox.replying(mail.account, mail.thread!, Date.now(), mail.key);
            if (waiting === "held" || waiting === "sending" || waiting === "home") throw new Refusal("A reply is already on its way. Check Sent first.");
            if (waiting === "unsure" && message.retry !== true) throw new Refusal("It may already have sent. Check Sent before trying again.");
            if (!older) this.outbox.hold(mail, message.hold, approved, repeated);
            else if (proven) older.confirm();
          } finally { check.finish(); }
        } else this.outbox.hold(mail, message.hold, approved, repeated);
        return outbox([mail.key]);
      }
      case "mail.unsend":
        this.outbox.undo(String(message.key));
        return outbox();
      case "mail.outbox.clear":
        this.outbox.clear(String(message.key));
        return outbox();
      case "mail.outbox":
        return outbox(message.keys, message.writing);
      case "mail.outbox.item":
        return send({ type: "mail.outbox.item", id, item: this.outbox.item(String(message.key)) });
      case "mail.draft.save": {
        const mail = composeOf(message.compose, true);
        if (mail.forward) throw new Refusal("A forward can't be saved as a draft yet");
        const source = mail.draft ?? (mail.thread && message.opened && !mail.files?.length ? [...this.drafts.values()].find((entry) =>
          entry.account === mail.account && entry.thread === mail.thread && entry.saved?.revision === message.opened)?.saved?.draft : undefined);
        const key = source ? JSON.stringify([mail.account, source]) : !mail.thread ? `${mail.account}:${mail.key}` : undefined;
        const earlier = key ? this.creating.get(key) : undefined;
        if (source && earlier) throw new Refusal("Mail is still saving this draft. Try again in a moment.");
        const files = Boolean(mail.files?.length || mail.draft_files);
        const saving = (async () => {
          const previous = earlier && (!earlier.files || files) ? await earlier.saving.catch(() => undefined) : undefined;
          const route = await this.route(mail.account);
          if (this.outbox.items().some((item) => item.key === mail.key && item.state !== "failed" && item.state !== "unsure")) throw new Refusal("It's already on its way");
          if (mail.draft_files && message.compose.draft_evidence !== undefined) mail.draft_evidence = await draftEvidence(mail, message.compose.draft_evidence);
          if (mail.thread) {
            const opened = message.opened ?? mail.opened;
            const kept = mail.draft_files && mail.draft ? await checkDraft(this.reader(route), mail.draft, opened) : undefined;
            if (kept) mail.draft_evidence = (await checkedFiles(mail, kept)).evidence;
            return this.saveReply(route, mail.thread, mail, typeof message.base === "number" ? message.base : undefined, opened, kept);
          }
          const target = previous ? { ...mail, draft: previous.draft, opened: previous.revision } : { ...mail, opened: mail.opened ?? (gmailId(message.opened) ? message.opened : undefined) };
          const over = this.replies.overAs(await sha256(route.id), target);
          if (over) throw new Refusal(OVER_ERROR[over]);
          return this.saveDraft(this.writer(route), target, true, this.reader(route));
        })();
        if (key) this.creating.set(key, { saving, files });
        const copy = await saving.finally(() => {
          if (key && this.creating.get(key)?.saving === saving) this.creating.delete(key);
        });
        return send({ type: "mail.draft", id, ...copy });
      }
      case "mail.draft.discard": {
        const { draft, opened } = message;
        if (!gmailId(draft)) throw new Refusal("That draft is gone");
        if (!gmailId(opened)) throw new Refusal("Open this draft again before discarding it");
        const route = await this.route(message.account), mailbox = await sha256(route.id);
        if (this.replies.discarded(mailbox, draft, opened)) return send({ type: "ok", id });
        const run = this.reader(route);
        const body = await checkDraft(run, draft, opened);
        const text = this.replies.threadOf(mailbox, draft) ? undefined : body?.text;
        const settle = this.replies.discarding(mailbox, draft, (key) => this.outbox.items().some((item) => item.key === key));
        try {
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
        const { account, source } = message;
        const entry = source && this.uploadSource(account, source.thread, source.draft, source.opened);
        const issued = await apps.upload("GMAIL_SEND_EMAIL", { app, ...file });
        if (entry?.files && typeof entry.files !== "boolean") {
          const digest = await sha256(JSON.stringify({ key: issued.key, name: message.name.slice(0, 255), mime: file.mime, size: message.size }));
          entry.issued = [...(entry.issued ?? []), digest].slice(-FILES_MAX);
        }
        return send({ type: "mail.upload", id, ...issued });
      }
      default:
        throw new Refusal("Mail can't do that yet");
    }
  }
}
