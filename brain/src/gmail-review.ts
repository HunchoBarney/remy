import { Refusal } from "./calendar.ts";
import { sha256 } from "./homes.ts";
import type { GmailReview } from "./mail-contract.ts";
import type { KeptReply } from "./mail-read.ts";

export const UPDATE_REPLY = "Update Remy to send Gmail replies. Check Sent first. An earlier reply might not appear there.";
export const REVIEW_REPLY = "Review this conversation again before sending. An earlier reply might not appear in Sent.";

export type Session = { home: object; socket: object; live: () => boolean };
type Ticket = { side: string; plain?: string; socket: object; live: () => boolean; scope: string; at: number; body: string; snapshot: string; busy: boolean };
const books = new WeakMap<object, Map<string, Ticket>>();
const lifetime = 5 * 60_000;

export function closeReviews(home: object) {
  books.get(home)?.clear();
}

function book(home: object) {
  let rows = books.get(home);
  if (!rows) books.set(home, rows = new Map());
  const now = Date.now();
  for (const [key, row] of rows) if (!row.busy && (!row.live() || row.at > now || row.at + lifetime <= now)) rows.delete(key);
  return rows;
}

export type ReviewSource = {
  account: string;
  thread: string;
  body: readonly ["home" | "mail", unknown];
  plain?: string[];
  read: () => Promise<{ snapshot: string; view: Omit<GmailReview, "ticket">; kept?: KeptReply }>;
};

export async function prepareReply(session: Session, source: ReviewSource): Promise<GmailReview> {
  const { home, socket, live } = session;
  const rows = book(home);
  const side = source.body[0];
  const [scope, plain] = await Promise.all([
    sha256(JSON.stringify([source.account, source.thread])),
    source.plain && sha256(JSON.stringify(source.plain)),
  ]);
  let checking = false;
  for (const [id, row] of rows) if (row.scope === scope) {
    if (row.busy) checking = true;
    else if (row.socket === socket && (row.side === side || !plain || plain !== row.plain)) rows.delete(id);
  }
  if (rows.size >= 64 || !live()) throw new Refusal(REVIEW_REPLY);
  const ticket = crypto.randomUUID();
  const row = { socket, live, scope, side, plain, at: Date.now(), busy: false, body: "", snapshot: "" };
  rows.set(ticket, row);
  const timer: unknown = setTimeout(() => rows.delete(ticket), lifetime);
  if (typeof timer === "object" && timer && "unref" in timer) (timer as { unref(): void }).unref();
  try {
    const only = { snapshot: "check", view: { checkOnly: true as const, from: "", to: [], messages: [] } };
    const { snapshot, view } = checking ? only : await source.read().catch(() => only);
    row.body = await sha256(JSON.stringify(source.body));
    row.snapshot = snapshot;
    if (book(home).get(ticket) !== row || !live()) throw new Refusal(REVIEW_REPLY);
    return { ...view, ticket };
  } catch (error) {
    rows.delete(ticket);
    throw error;
  }
}

export function cancelReply(session: Session, ticket: string) {
  const rows = book(session.home), row = rows.get(ticket);
  if (row?.socket === session.socket && !row.busy) rows.delete(ticket);
}

export async function takeReply(session: Session, source: ReviewSource, ticket: string) {
  const { home, socket, live } = session;
  const rows = book(home), row = rows.get(ticket);
  if (!row || row.socket !== socket || !row.snapshot || row.busy) throw new Refusal(REVIEW_REPLY);
  row.busy = true;
  for (const [key, other] of rows) if (other !== row && !other.busy && other.scope === row.scope) rows.delete(key);
  const release = () => rows.delete(ticket);
  const current = () => {
    if (rows.get(ticket) !== row || !row.live() || !live() || Date.now() < row.at || Date.now() >= row.at + lifetime) throw new Refusal(REVIEW_REPLY);
  };
  try {
    if (row.scope !== await sha256(JSON.stringify([source.account, source.thread])) || row.body !== await sha256(JSON.stringify(source.body))) throw new Refusal(REVIEW_REPLY);
    current();
    let dispatched = false;
    return {
      current, release, checkOnly: row.snapshot === "check",
      canDispatch() {
        current();
        dispatched = true;
        return true;
      },
      get dispatched() { return dispatched; },
      async verify() {
        current();
        if (row.snapshot === "check") throw new Refusal(REVIEW_REPLY);
        const { snapshot, kept } = await source.read().catch(() => { throw new Refusal(REVIEW_REPLY); });
        if (row.snapshot !== snapshot) throw new Refusal(REVIEW_REPLY);
        current();
        return kept;
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

export type ReplyPermit = Awaited<ReturnType<typeof takeReply>>;
