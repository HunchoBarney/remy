import type OpenAI from "openai";
import { type AccountRoute, ComposioError, connectionKey, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { sha256 } from "./homes.ts";
import { limitReply, transient } from "./keys.ts";
import type { MailAnswer, MailCompose, MailFile, MailOut, MailRequest, MailView } from "./mail-contract.ts";
import { mailHelp, type MailStyle, mailStyle } from "./mail-help.ts";
import { MailOutbox } from "./mail-outbox.ts";
import type { Judged } from "./mail-judge.ts";
import { draftIds, gmailId, mailAccount, mailBody, mailFile, mailPage, type MailRun, mailThread, mailWords, messageId, onlyTo, sentWords, type Sorter, threadMessages, unseen } from "./mail-read.ts";
import { changeOf, changeThread, composeOf, deliver, fileOf, saveDraft, sentCopy } from "./mail-send.ts";
import { type MailSent, mailSent, mailSort, sortedView } from "./mail-sort.ts";
import type { Sql } from "./memory.ts";
import { SavedReplies, unchanged } from "./saved-replies.ts";

const FILES_GONE = "The draft with these files was sent or deleted. Add the files again.";
/** A mail read he's waiting on: longer than Gmail's slow days, shorter than his patience. */
const READ_MS = 20_000;
const RETRY_MS = 600;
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
  timeZone?(): Promise<string | undefined>;
  /** What the judge has said of a mailbox's messages, by Gmail's id. */
  judged?(account: string): Promise<(message: string) => Judged | undefined>;
  fetch?: typeof fetch;
  readMs?: number;
  recheckMs?: number;
}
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
  private readonly drafts = new Map<string, { id: Promise<string>; files: boolean }>();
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
      deliver: (mail) => this.deliver(mail),
      sent: async (mail, since, pressed) => sentCopy(this.reader(await this.route(mail.account)), mail, since, pressed),
      gone: async (mail) => {
        if (mail.thread && !mail.forward) {
          const route = await this.route(mail.account).catch(() => undefined);
          if (route) this.replies.sent(await sha256(route.id), mail.thread, mail);
          this.host.replied?.();
        }
        await this.dropDraft(mail);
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
  private writer(route: Route): MailRun {
    return async (tool, args) => {
      const apps = await this.host.apps();
      if (!apps) throw new Refusal("Cloud apps aren't available");
      return apps.execute(tool, args, undefined, { app: route.app, id: route.id });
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

  private async deliver(mail: MailCompose): Promise<string | undefined> {
    const route = await this.route(mail.account), timeZone = await this.host.timeZone?.();
    const { thread, seen, shown } = mail;
    if (thread && seen) {
      const unsent = await unseen(this.reader(route), thread, seen);
      if (unsent) throw new Refusal(unsent.text);
    } else if (thread && shown) {
      const unsent = await unseen(this.reader(route), thread, shown, undefined, { after: "you opened this" });
      if (unsent) throw new Refusal(unsent.why);
    }
    return deliver(this.writer(route), mail, timeZone).finally(() => this.sent.delete(mail.account));
  }

  /** The Gmail draft a message was saved as, once the message itself is in Sent. */
  private async dropDraft(mail: MailCompose): Promise<void> {
    const saved = this.drafts.get(mail.key);
    this.drafts.delete(mail.key);
    const draft = await saved?.id.catch(() => undefined) ?? mail.draft;
    if (draft && !mail.draft_files) await this.route(mail.account).then((route) => this.deleteDraft(route, draft)).catch((error) => this.failed("mail.draft.discard", error));
  }

  private saveDraft(run: MailRun, mail: MailCompose): Promise<string> {
    const files = Boolean(mail.files?.length || mail.draft_files);
    const kept = this.drafts.get(mail.key);
    // Gmail keeps a draft's files when it's saved without any, so once he has removed them all Mail asks for a new one.
    const earlier = kept?.files && !files && !mail.draft ? undefined : kept?.id;
    const saving = (async () => {
      const draft = this.free(mail, await earlier?.catch(() => undefined) ?? mail.draft);
      if (mail.draft_files && !draft) throw new Refusal(FILES_GONE);
      return saveDraft(run, { ...mail, draft }).catch((error) => {
        if (!draft || !(error instanceof ComposioError) || error.status !== 404) throw error;
        if (mail.draft_files) throw new Refusal(FILES_GONE);
        return saveDraft(run, { ...mail, draft: undefined });
      });
    })();
    this.drafts.set(mail.key, { id: saving, files });
    if (this.drafts.size > 50) this.drafts.delete(this.drafts.keys().next().value!);
    return saving;
  }

  /** The draft to save this message in, or none when that one is going: with another message he sent, or deleted. */
  private free(mail: MailCompose, draft = mail.draft): string | undefined {
    return draft && !this.retired.has(`${mail.account}:${draft}`) && !this.outbox.claims(mail.account, draft, mail.key) ? draft : undefined;
  }

  /** Home sent what this draft was saved with. Deletes it, unless Gmail's copy is anything else by now; answers whether it did. */
  async sentFromHome(account: string, thread: string, { draft, text, to }: { draft: string; text: string; to?: string }): Promise<boolean> {
    const key = `${account}:${draft}`;
    this.retired.add(key);
    try {
      const route = await this.route(account);
      const run = this.reader(route);
      for (let i = 0; i < 2; i++) {
        // Gmail can take a moment to list one he has just saved.
        if (i) await waits(this.host.recheckMs ?? 3000);
        const [messages, ids] = await Promise.all([threadMessages(run, thread), draftIds(run)]);
        const copy = messages.find((raw) => ids.get(messageId(raw) ?? "") === draft);
        if (!copy) continue;
        if (!to || !onlyTo(copy, to) || !unchanged(copy.messageText ?? copy.preview?.body, text)) return false;
        await this.deleteDraft(route, draft);
        return true;
      }
    } catch (error) {
      await this.failed("mail.draft.discard", error);
    } finally {
      this.retired.delete(key);
    }
    return false;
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

  /** Saves a reply where Home finds it too, from before Gmail is asked: what he wrote before it is old from then on. */
  private async saveReply(route: Route, thread: string, mail: MailCompose): Promise<string> {
    const mailbox = await sha256(route.id);
    const version = this.replies.saving(mailbox, thread, { ...mail, draft: this.free(mail) });
    let draft: string | undefined;
    try {
      return draft = await this.saveDraft(this.writer(route), mail);
    } finally {
      this.replies.saved(mailbox, thread, version, draft);
      this.host.saved?.();
    }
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

  async handle(message: MailRequest, send: Answer, mind?: MailMind): Promise<void> {
    try {
      if (isMailRead(message)) await this.read(message, send);
      else if (message.type === "mail.help") send({ type: "mail.help", id: message.id, ...await this.help(message, mind) });
      else await this.write(message, send);
    } catch (error) {
      send({ type: "error", id: message.id, error: await this.failed(message.type, error) });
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
        return send({ type: "mail.thread", id, thread: await this.from(route, (run) => mailThread(run, message.account, message.thread, undefined, () => this.sorter(route, true))) });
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

  private async write(message: Exclude<MailRequest, MailRead | { type: "mail.help" }>, send: (answer: MailAnswer) => void): Promise<void> {
    const { id } = message;
    const outbox = (keys?: unknown) => send({ type: "mail.outbox", id, items: this.outbox.items(), ...(keys ? { spent: this.outbox.spent(keys) } : {}) });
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
      case "mail.send": {
        const mail = composeOf(message.compose);
        await this.route(mail.account);
        this.outbox.hold(mail, message.hold);
        return outbox([mail.key]);
      }
      case "mail.unsend":
        this.outbox.undo(String(message.key));
        return outbox();
      case "mail.outbox.clear":
        this.outbox.clear(String(message.key));
        return outbox();
      case "mail.outbox":
        return outbox(message.keys);
      case "mail.outbox.item":
        return send({ type: "mail.outbox.item", id, item: this.outbox.item(String(message.key)) });
      case "mail.draft.save": {
        const mail = composeOf(message.compose, true);
        if (mail.forward) throw new Refusal("A forward can't be saved as a draft yet");
        const route = await this.route(mail.account);
        if (this.outbox.items().some((item) => item.key === mail.key && item.state !== "failed" && item.state !== "unsure")) throw new Refusal("It's already on its way");
        return send({ type: "mail.draft", id, draft: await (mail.thread ? this.saveReply(route, mail.thread, mail) : this.saveDraft(this.writer(route), mail)) });
      }
      case "mail.draft.discard": {
        if (typeof message.draft !== "string" || !/^[\w-]{1,128}$/.test(message.draft)) throw new Refusal("That draft is gone");
        const route = await this.route(message.account);
        const settle = this.replies.discarding(await sha256(route.id), message.draft);
        try {
          await this.deleteDraft(route, message.draft);
          settle(true);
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
