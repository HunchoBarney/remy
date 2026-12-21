import type OpenAI from "openai";
import { type AccountRoute, ComposioError, connectionKey, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { limitReply, transient } from "./keys.ts";
import type { MailAnswer, MailCompose, MailFile, MailOut, MailRequest, MailView } from "./mail-contract.ts";
import { mailHelp, type MailStyle, mailStyle } from "./mail-help.ts";
import { MailOutbox } from "./mail-outbox.ts";
import { gmailId, mailAccount, mailBody, mailFile, mailPage, type MailRun, mailThread, mailWords, sentWords } from "./mail-read.ts";
import { changeOf, changeThread, composeOf, deliver, fileOf, saveDraft, sentCopy } from "./mail-send.ts";
import type { Sql } from "./memory.ts";

/** A mail read he's waiting on: longer than Gmail's slow days, shorter than his patience. */
const READ_MS = 20_000;
const RETRY_MS = 600;
/** How long Remy gets to write or read one for him, and how long what it learned of his style is used. */
const HELP_MS = 45_000;
const STYLE_MS = 30 * 24 * 60 * 60_000;
const STYLE = "mailStyle:";
const HELPS = ["summary", "reply", "event", "task"];
/** Conversations one change covers, and how many Gmail is asked about at once. */
const CHANGES_MAX = 100;
const CHANGES_AT_ONCE = 5;
/** How long the list of connected mailboxes is trusted; a connect, a removal or a refusal drops it at once. */
const ROUTES_MS = 10 * 60_000;
export const MAIL_ROUTES = "mailRoutes";

export const MAIL_READS = ["mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file"] as const;
export type MailRead = Extract<MailRequest, { type: (typeof MAIL_READS)[number] }>;
/** Whether a message only looks. Everything else, and anything added later, needs a socket that proved its device key. */
export const mailLooks = (message: { type: string }) => isMailRead(message) || ["mail.outbox", "mail.help"].includes(message.type);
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
  push(items: MailOut[]): void;
  /** Wake the brain by \`due\`, even if it sleeps before then. */
  wake(due: number): void;
  timeZone?(): Promise<string | undefined>;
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
  /** The Gmail draft each message he's writing was last saved as, so saves of one message follow each other. */
  private readonly drafts = new Map<string, Promise<string>>();
  readonly outbox: MailOutbox;

  constructor(private readonly host: MailHost) {
    this.outbox = new MailOutbox(host.sql, {
      deliver: (mail) => this.deliver(mail),
      sent: async (mail, since) => sentCopy(this.reader(await this.route(mail.account)), mail, since),
      outcome: (error) => error instanceof Error && /^(?:UnconfirmedWrite|AppError)$/.test(error.name) ? "answered" : unknownOutcome(error) ? "unknown" : "refused",
      reason: mailFailure,
      changed: () => host.push(this.outbox.items()),
      wake: (due) => host.wake(due),
    }, undefined, host.recheckMs);
  }

  /** Gmail was disconnected, or one mailbox of it was: forget which there are, and send nothing more from it. */
  async removed(key?: string): Promise<void> {
    const kept = await this.host.storage.get<{ routes: Route[] }>(MAIL_ROUTES);
    const accounts = key ? [key] : new Set([...(kept?.routes ?? []), ...this.outbox.items().map((item) => ({ key: item.account }))].map((one) => one.key));
    await this.forget();
    for (const account of accounts) {
      this.outbox.drop(account);
      await this.host.storage.delete(STYLE + account);
    }
  }

  /** A mailbox was connected, removed or refused: ask again which there are, and hold back answers already on their way from one that's gone. */
  async forget(): Promise<void> {
    this.revision++;
    this.routes = undefined;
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

  private async deliver(mail: MailCompose): Promise<string | undefined> {
    const run = this.writer(await this.route(mail.account));
    const thread = await deliver(run, mail, await this.host.timeZone?.());
    const saved = this.drafts.get(mail.key);
    this.drafts.delete(mail.key);
    const draft = await saved?.catch(() => undefined) ?? mail.draft;
    if (draft) await run("GMAIL_DELETE_DRAFT", { draft_id: draft }).catch((error) => this.failed("mail.draft.discard", error));
    return thread;
  }

  private saveDraft(run: MailRun, mail: MailCompose): Promise<string> {
    const earlier = this.drafts.get(mail.key);
    const saving = (async () => {
      const draft = await earlier?.catch(() => undefined) ?? mail.draft;
      return saveDraft(run, { ...mail, draft }).catch((error) => {
        if (!draft || !(error instanceof ComposioError) || error.status !== 404) throw error;
        return saveDraft(run, { ...mail, draft: undefined });
      });
    })();
    this.drafts.set(mail.key, saving);
    if (this.drafts.size > 50) this.drafts.delete(this.drafts.keys().next().value!);
    return saving;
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
        const accounts = await Promise.all((await this.accounts()).map((route) => mailAccount(this.reader(route), route.key)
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
          const page = await mailPage(this.reader(route), route.key, view, typeof cursor === "string" ? cursor : undefined)
            .catch(async (error) => ({ account: route.key, rows: [], error: await this.failed(message.type, error) }));
          send({ type: "mail.page", id, page, left: --left });
        }));
        return;
      }
      case "mail.thread": {
        if (!gmailId(message.thread)) throw new Refusal("That conversation is gone");
        return send({ type: "mail.thread", id, thread: await mailThread(this.reader(await this.route(message.account)), message.account, message.thread) });
      }
      case "mail.body": {
        if (!gmailId(message.message)) throw new Refusal("That message is gone");
        return send({ type: "mail.body", id, message: await mailBody(this.reader(await this.route(message.account)), message.message) });
      }
      case "mail.file": {
        const file = message.file as Partial<MailFile> | undefined;
        if (!gmailId(message.message) || typeof file?.id !== "string" || !file.id || file.id.length > 4096) throw new Refusal("That file is gone");
        const run = this.reader(await this.route(message.account));
        const wanted = { id: file.id, name: typeof file.name === "string" ? file.name : "", mime: typeof file.mime === "string" ? file.mime.toLowerCase() : "" };
        return send({ type: "mail.file", id, ...await mailFile(run, message.message, wanted, message.inline === true, AbortSignal.timeout(this.host.readMs ?? READ_MS), this.host.fetch) });
      }
    }
  }
  private async help(message: Extract<MailRequest, { type: "mail.help" }>, mind?: MailMind) {
    const { kind } = message;
    if (!mind || !HELPS.includes(kind)) throw new Refusal("Mail can't do that yet");
    if (!gmailId(message.thread)) throw new Refusal("That conversation is gone");
    const route = await this.route(message.account);
    const run = this.reader(route);
    const { subject, messages } = await mailWords(run, message.thread);
    if (!messages.length) throw new Refusal("That conversation is gone");
    const signal = AbortSignal.timeout(HELP_MS);
    const to = kind === "reply" ? messages.filter((one) => !one.from.you).pop()?.from.email : undefined;
    const samples = to ? await sentWords(run, 4, to, signal).catch(() => []) : [];
    const style = kind === "reply" ? await this.style(route, run, mind, samples.length < 2, signal).catch((error) => { void this.failed("mail.style", error); return undefined; }) : undefined;
    const help = await mailHelp(mind.client, mind.model, {
      kind, subject, messages, now: Date.now(), timeZone: await this.host.timeZone?.() ?? "America/Los_Angeles", samples, ...(style ? { style } : {}), ...(typeof message.note === "string" ? { note: message.note } : {}),
    }, signal).catch((error) => {
      if (error instanceof Refusal || limitReply(error)) throw error;
      void this.failed("mail.help", error);
      throw new Refusal("Remy couldn't finish that");
    });
    await this.route(message.account);
    return help;
  }

  /** How he writes from this mailbox: learned once from his sent mail, and only when there's nothing better to go by. */
  private async style(route: Route, run: MailRun, mind: MailMind, learn: boolean, signal: AbortSignal): Promise<MailStyle | undefined> {
    const kept = await this.host.storage.get<MailStyle>(STYLE + route.key);
    if ((kept && Date.now() - kept.at < STYLE_MS) || !learn) return kept;
    const revision = this.revision;
    const style = await mailStyle(mind.client, mind.model, await sentWords(run, 12, undefined, signal), Date.now(), signal);
    if (style && revision === this.revision) await this.host.storage.put(STYLE + route.key, style);
    return style;
  }

  private async write(message: Exclude<MailRequest, MailRead | { type: "mail.help" }>, send: (answer: MailAnswer) => void): Promise<void> {
    const { id } = message;
    const outbox = () => send({ type: "mail.outbox", id, items: this.outbox.items() });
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
        return outbox();
      }
      case "mail.unsend":
        this.outbox.undo(String(message.key));
        return outbox();
      case "mail.outbox.clear":
        this.outbox.clear(String(message.key));
        return outbox();
      case "mail.outbox":
        return outbox();
      case "mail.draft.save": {
        const mail = composeOf(message.compose, true);
        if (mail.forward) throw new Refusal("A forward can't be saved as a draft yet");
        const run = this.writer(await this.route(mail.account));
        if (this.outbox.items().some((item) => item.key === mail.key && item.state !== "failed" && item.state !== "unsure")) throw new Refusal("It's already on its way");
        return send({ type: "mail.draft", id, draft: await this.saveDraft(run, mail) });
      }
      case "mail.draft.discard": {
        if (typeof message.draft !== "string" || !/^[\w-]{1,128}$/.test(message.draft)) throw new Refusal("That draft is gone");
        await this.writer(await this.route(message.account))("GMAIL_DELETE_DRAFT", { draft_id: message.draft }).catch((error) => {
          if (!(error instanceof ComposioError) || error.status !== 404) throw error;
        });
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
