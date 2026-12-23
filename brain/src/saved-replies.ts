import type { MailCompose, MailOutState } from "./mail-contract.ts";
import type { Sql } from "./memory.ts";

/** Longer replies are left for Mail to show. */
const TEXT_MAX = 10_000;
/** How long a change may go unanswered by Gmail before it counts as failed. */
const SAVING_MS = 60_000;
/** How long Gmail may take to list a draft it has just saved. */
const LISTED_MS = 30_000;
/** How long a save that failed is pointed to although Gmail has no draft: his words are only in Mail then. */
const LOST_MS = 60 * 60_000;
const KEPT_MS = 30 * 24 * 60 * 60_000;

export interface SavedReply {
  /** When it was last saved. Never the same twice for one conversation. */
  version: number;
  /** His words, when they go to one person with nothing attached; "" for a reply only Mail can show. */
  text: string;
  to?: string;
  /** Its Gmail draft. */
  draft?: string;
  /** Saving: Gmail hasn't answered his last change yet. Failed: it didn't take his last words. Native: written in Gmail, so all that's known is that it's there. */
  state: "saving" | "saved" | "failed" | "native";
  /** He had saved one in Mail before he changed it in Gmail. */
  replaced?: true;
  /** The feed item Home sent this version for without Gmail saying whether it went. */
  tried?: string;
}

/** A reply from Home and what it was made from: the version of his own it is (`saved`, `edited` once he changed it there), or the one he saw and set aside (`over`). */
export interface HomeReply { text: string; saved?: unknown; edited?: unknown; over?: unknown }

/**
 * Why a reply sent from Home can't go: his own in the same conversation is newer than the one it showed, or already on
 * its way. `shown` is what Home may offer of `saved`. A Home from before saved replies names no version.
 */
export function staleReply(reply: HomeReply, saved: SavedReply | undefined, shown: string | undefined, suggested: string | undefined, waiting: MailOutState | "home" | undefined): string | undefined {
  if (waiting === "home") return "Your reply is already on its way.";
  if (waiting === "held" || waiting === "sending") return "Your reply from Mail is already on its way.";
  if (waiting === "failed") return "Your reply in Mail didn't send. Send it again or remove it there first.";
  if (waiting === "unsure") return "Your reply from Mail may already have sent. Check it in Mail first.";
  if (waiting === "sent") return "You just answered this from Mail. Check the conversation first.";
  if (saved?.state === "saving") return "Mail is still saving your reply. Try again in a moment.";
  const same = shown?.trim() === reply.text;
  const fits = reply.over !== undefined ? reply.over === saved?.version
    : reply.saved !== undefined ? reply.saved === saved?.version && shown !== undefined && (same || reply.edited === true)
    : !saved || same || (saved.state === "native" && !saved.replaced && reply.text !== suggested?.trim());
  return fits ? undefined : "Your reply changed in Mail. Check it, then send.";
}

const words = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
/** Whether a draft in Gmail still says exactly what was saved. */
export const unchanged = (copy: unknown, text: string) => typeof copy === "string" && words(copy) === words(text);

/**
 * The reply he has begun in a conversation and not sent, one for each, so Home offers what he wrote last instead of
 * what Remy suggested before it. By the mailbox's hash, as in a feed item's id, and Gmail's conversation id.
 */
export class SavedReplies {
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS feed_saved (mailbox TEXT NOT NULL, thread TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL,
      person TEXT, draft TEXT, composer TEXT, state TEXT NOT NULL, since INTEGER NOT NULL, tried TEXT, PRIMARY KEY (mailbox, thread))`);
  }

  any(mailbox: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_saved WHERE mailbox = ? LIMIT 1", mailbox).toArray().length > 0;
  }

  find(mailbox: string, thread: string): SavedReply | undefined {
    const row = this.sql.exec("SELECT version, text, person, draft, composer, state, since, tried FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread).toArray()[0];
    if (!row) return undefined;
    const state = row.state === "saving" && this.now() - Number(row.since) >= SAVING_MS ? "failed" : row.state as SavedReply["state"];
    return { version: Number(row.version), text: state === "failed" ? "" : String(row.text), ...(row.person == null ? {} : { to: String(row.person) }),
      ...(row.draft == null ? {} : { draft: String(row.draft) }), state,
      ...(state === "native" && row.composer != null ? { replaced: true as const } : {}), ...(row.tried == null ? {} : { tried: String(row.tried) }) };
  }

  /** Mail is about to save this reply: from here on it's what he wrote last. Returns its version, for `saved`. */
  saving(mailbox: string, thread: string, mail: MailCompose): number {
    this.sql.exec("DELETE FROM feed_saved WHERE version < ?", this.now() - KEPT_MS);
    const plain = mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files && mail.text.length <= TEXT_MAX && mail.text.trim();
    return this.put(mailbox, thread, { text: plain ? mail.text : "", to: plain ? mail.to[0].toLowerCase() : undefined, draft: mail.draft, composer: mail.key, state: "saving" });
  }

  /** Gmail answered that save with the draft it's in, or didn't take it. */
  saved(mailbox: string, thread: string, version: number, draft?: string): void {
    this.sql.exec("UPDATE feed_saved SET state = ?, draft = COALESCE(?, draft) WHERE mailbox = ? AND thread = ? AND version = ?", draft ? "saved" : "failed", draft ?? null, mailbox, thread, version);
  }

  /** What a fresh read of the conversation says of his drafts in it: one he wrote or changed in Gmail is only pointed to, and one that's gone is forgotten. */
  seen(mailbox: string, thread: string, drafts: string[], since: number): void {
    const row = this.find(mailbox, thread);
    if (row && (row.state === "saving" || row.version > since - LISTED_MS)) return;
    if (!drafts.length) return row?.state === "failed" && row.version > since - LOST_MS ? undefined : this.gone(mailbox, thread);
    if (!row || (row.text && !drafts.some((copy) => unchanged(copy, row.text)))) this.put(mailbox, thread, { text: "", composer: row && "", state: "native" });
  }

  /** He is throwing this draft away. Home can't send it from here on; call the answer with whether it went. */
  discarding(mailbox: string, draft: string): (went: boolean) => void {
    const row = this.sql.exec("SELECT thread, version, state FROM feed_saved WHERE mailbox = ? AND draft = ?", mailbox, draft).toArray()[0];
    if (!row) return () => {};
    const its = [mailbox, String(row.thread), Number(row.version)] as const;
    this.sql.exec("UPDATE feed_saved SET state = 'saving', since = ? WHERE mailbox = ? AND thread = ? AND version = ?", this.now(), ...its);
    return (went) => {
      if (went) this.gone(...its);
      else this.sql.exec("UPDATE feed_saved SET state = ? WHERE mailbox = ? AND thread = ? AND version = ?", String(row.state), ...its);
    };
  }

  /** The conversation has no unsent reply any more, or none of this `version`. */
  gone(mailbox: string, thread: string, version?: number): void {
    this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ? AND thread = ? AND version = COALESCE(?, version)", mailbox, thread, version ?? null);
  }

  /** Mail sent this message, so what it was saved as is over. One he began beside it stays. */
  sent(mailbox: string, thread: string, mail: MailCompose): void {
    this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ? AND thread = ? AND (composer = ? OR draft = ? OR state = 'native')", mailbox, thread, mail.key, mail.draft ?? null);
  }

  /** Home sent this version for `item` and nobody said whether it went. */
  tried(mailbox: string, thread: string, version: number, item: string): void {
    this.sql.exec("UPDATE feed_saved SET tried = ? WHERE mailbox = ? AND thread = ? AND version = ?", item, mailbox, thread, version);
  }

  /** It's settled whether that one went. */
  sure(item: string): void {
    this.sql.exec("UPDATE feed_saved SET tried = NULL WHERE tried = ?", item);
  }

  /** A mailbox was removed, or Gmail altogether. */
  drop(mailbox?: string): void {
    if (mailbox) this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ?", mailbox);
    else this.sql.exec("DELETE FROM feed_saved");
  }

  private put(mailbox: string, thread: string, reply: { text: string; to?: string; draft?: string; composer?: string; state: SavedReply["state"] }): number {
    const now = this.now();
    const version = Math.max(now, (this.find(mailbox, thread)?.version ?? 0) + 1);
    this.sql.exec("INSERT OR REPLACE INTO feed_saved (mailbox, thread, version, text, person, draft, composer, state, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      mailbox, thread, version, reply.text, reply.to ?? null, reply.draft ?? null, reply.composer ?? null, reply.state, now);
    return version;
  }
}
