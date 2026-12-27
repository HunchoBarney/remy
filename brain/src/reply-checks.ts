import { Refusal } from "./calendar.ts";
import { sha256 } from "./homes.ts";
import type { Kept } from "./feed.ts";
import type { CardSend } from "./home-send.ts";
import type { MailRequest } from "./mail-contract.ts";

export type Readbacks = Map<string, { item: Kept; at: number }>;

export const UPDATE_REPLY = "Update Remy to send Gmail replies. Check Sent before trying again.";
export const REVIEW_REPLY = "Check Sent, then review this reply again before sending.";

type Permit = {
  ws: WebSocket;
  scopes: string[];
  expires: number;
  order: number;
  fingerprint?: Promise<string>;
  draft?: string;
  slack: boolean;
  taken: boolean;
  writing?: true;
  readbacks?: Readbacks;
};

export const replySnapshot = (words: unknown) => JSON.stringify(words, (_, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
const fingerprint = (words: unknown) => sha256(replySnapshot(words));

export class ReplyChecks {
  private readonly pending = new Map<string, Permit>();
  private readonly starting = new WeakMap<object, string | null>();
  private order = 0;

  begin(ws: WebSocket, request: CardSend | Extract<MailRequest, { type: "mail.prepare" }>, limit: number) {
    const scopes: string[] = [];
    let draft: string | undefined, slack = false;
    if (request.type === "mail.prepare") {
      const mail = request.compose;
      if (!mail?.thread || mail.forward || !mail.key || !mail.account) return;
      scopes.push(mail.account + ":" + mail.thread, "key:" + mail.key);
      draft = mail.draft;
    } else {
      if (!Array.isArray(request.replies) || request.replies.length > limit) return;
      for (const reply of request.replies) {
        if (typeof reply?.item !== "string") continue;
        if (reply.item.startsWith("slack:")) slack = true;
        if (!reply.item.startsWith("gmail:") || !reply.route?.account || !reply.route.thread) continue;
        scopes.push(reply.route.account + ":" + reply.route.thread);
        if (reply.key) scopes.push("key:" + reply.key);
      }
    }
    if (!scopes.length) return;
    const now = Date.now();
    for (const [id, other] of this.pending) {
      if (other.expires <= now) this.pending.delete(id);
      else if (other.scopes.some((key) => scopes.includes(key))) {
        if (other.writing) {
          this.starting.set(request, null);
          return;
        }
        this.pending.delete(id);
      }
    }
    if (this.pending.size >= 100) return;
    const id = crypto.randomUUID();
    this.starting.set(request, id);
    this.pending.set(id, { ws, scopes, expires: now + 30_000, order: ++this.order, taken: false, draft, slack });
    setTimeout(() => this.pending.delete(id), 30_000).unref?.();
  }

  cancel(ws?: WebSocket, scope?: string) {
    for (const [id, permit] of this.pending) if ((!ws || ws === permit.ws) && (!scope || permit.scopes.includes(scope))) this.pending.delete(id);
  }

  disconnect(app: string, account?: string) {
    for (const [id, check] of this.pending) {
      if (app === "slack" ? check.slack : app === "gmail" && (!account || check.scopes.some((s) => s.startsWith(account + ":")))) this.pending.delete(id);
    }
  }

  discard(account: string, draft: string, threads: string[]) {
    for (const [id, check] of this.pending) {
      if (check.scopes.some((scope) => scope.startsWith(account + ":") && (check.draft === draft || threads.includes(scope.slice(account.length + 1))))) this.pending.delete(id);
    }
  }

  session(ws: WebSocket, request: object, live: () => boolean) {
    const current = (permit: Permit) => permit.ws === ws && permit.expires > Date.now() && live();
    return {
      prepare: (scopes: string[], words: unknown, readbacks?: Readbacks) => {
        const id = this.starting.get(request);
        this.starting.delete(request);
        if (id === null) throw new Refusal("Your reply is already on its way.");
        const start = id && this.pending.get(id);
        if (!id || !start || !current(start) || !scopes.length || scopes.length !== new Set(scopes).size) throw new Refusal(REVIEW_REPLY);
        for (const [otherId, other] of this.pending) {
          if (otherId === id || !other.scopes.some((key) => scopes.includes(key))) continue;
          if (other.order > start.order) throw new Refusal(REVIEW_REPLY);
          if (other.writing) throw new Refusal("Your reply is already on its way.");
          this.pending.delete(otherId);
        }
        this.pending.set(id, { ...start, scopes, fingerprint: fingerprint(words), readbacks });
        return id;
      },
      abandon: (id?: string) => {
        const permit = id && this.pending.get(id);
        if (id && permit && permit.ws === ws && !permit.taken) this.pending.delete(id);
      },
      take: async (id: string | undefined, words: unknown) => {
        const permit = id && this.pending.get(id);
        if (!id || !permit || !permit.fingerprint || permit.taken || !current(permit)) throw new Refusal(REVIEW_REPLY);
        permit.taken = true;
        const valid = () => this.pending.get(id) === permit && current(permit);
        const finish = () => this.pending.delete(id);
        if (await permit.fingerprint !== await fingerprint(words) || !valid()) {
          finish();
          throw new Refusal(REVIEW_REPLY);
        }
        return { valid, finish, readbacks: permit.readbacks, writing: () => { permit.writing = true; } };
      },
    };
  }
}

export type ReplySession = ReturnType<ReplyChecks["session"]>;
