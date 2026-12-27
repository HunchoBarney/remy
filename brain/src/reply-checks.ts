import { Refusal } from "./calendar.ts";
import { sha256 } from "./homes.ts";
import type { Kept } from "./feed.ts";

export type Readbacks = Map<string, { item: Kept; at: number }>;

export const UPDATE_REPLY = "Update Remy to send Gmail replies. Check Sent before trying again.";
export const REVIEW_REPLY = "Check Sent, then review this reply again before sending.";

type Permit = {
  ws: WebSocket;
  scopes: string[];
  expires: number;
  order: number;
  fingerprint: Promise<string>;
  taken: boolean;
  writing?: true;
  readbacks?: Readbacks;
};

const fingerprint = (words: unknown) => sha256(JSON.stringify(words, (_, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value));

export class ReplyChecks {
  private readonly pending = new Map<string, Permit>();
  private readonly starting = new WeakMap<object, { expires: number; order: number }>();
  private order = 0;
  private cancelled = 0;

  begin(request: object) {
    this.starting.set(request, { expires: Date.now() + 30_000, order: ++this.order });
  }

  cancel(ws?: WebSocket, scope?: string) {
    this.cancelled = this.order;
    for (const [id, permit] of this.pending) if ((!ws || ws === permit.ws) && (!scope || permit.scopes.includes(scope))) this.pending.delete(id);
  }

  session(ws: WebSocket, request: object, live: () => boolean) {
    const current = (permit: Permit) => permit.ws === ws && permit.expires > Date.now() && live();
    return {
      prepare: (scopes: string[], words: unknown, readbacks?: Readbacks) => {
        const start = this.starting.get(request);
        this.starting.delete(request);
        if (!start || start.order <= this.cancelled || start.expires <= Date.now() || !live() || !scopes.length || scopes.length !== new Set(scopes).size) throw new Refusal(REVIEW_REPLY);
        for (const [id, other] of this.pending) {
          if (other.expires <= Date.now()) this.pending.delete(id);
          else if (other.scopes.some((key) => scopes.includes(key))) {
            if (other.order > start.order) throw new Refusal(REVIEW_REPLY);
            if (other.writing) throw new Refusal("Your reply is already on its way.");
            this.pending.delete(id);
          }
        }
        if (this.pending.size >= 100) throw new Refusal(REVIEW_REPLY);
        const id = crypto.randomUUID();
        this.pending.set(id, { ws, scopes, ...start, fingerprint: fingerprint(words), taken: false, readbacks });
        if (readbacks?.size) setTimeout(() => this.pending.delete(id), start.expires - Date.now()).unref?.();
        return id;
      },
      abandon: (id?: string) => {
        const permit = id && this.pending.get(id);
        if (id && permit && permit.ws === ws && !permit.taken) this.pending.delete(id);
      },
      take: async (id: string | undefined, words: unknown) => {
        const permit = id && this.pending.get(id);
        if (!id || !permit || permit.taken || !current(permit)) throw new Refusal(REVIEW_REPLY);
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
