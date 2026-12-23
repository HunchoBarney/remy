import type { MailCompose, MailOutState } from "./mail-contract.ts";
import type { Sql } from "./memory.ts";

/** Longer replies are left for Mail to show. */
const TEXT_MAX = 10_000;
/** How long a save may go unanswered before it stops holding back a send from Home. */
const SAVING_MS = 60_000;
/** How long Gmail may take to list a draft it has just saved. */
const LISTED_MS = 30_000;
const KEPT_MS = 30 * 24 * 60 * 60_000;

export interface SavedReply {
  /** When it was last saved. Never the same twice for one conversation. */
  version: number;
  /** His words, when they go to one person with nothing attached; "" for a reply only Mail can show. */
  text: string;
  to?: string;
  /** Its Gmail draft. */
  draft?: string;
  /** Written in Gmail, so all that's known is that it's there. */
  native: boolean;
  /** Gmail hasn't answered this save yet. */
  saving: boolean;
}

/**
 * Why a reply sent from Home can't go: his own in the same conversation is newer than the one it showed, or already on
 * its way. `seen` is the version Home showed, sent as it was or changed there (`saved`), or set aside (`over`).
 */
export function staleReply(text: string, seen: { saved?: unknown; over?: unknown }, saved: SavedReply | undefined, waiting: Exclude<MailOutState, "sent"> | undefined): string | undefined {
  if (waiting === "held" || waiting === "sending") return "Your reply from Mail is already on its way.";
  if (waiting === "failed") return "Your reply in Mail didn't send. Send it again or remove it there first.";
  if (waiting === "unsure") return "Your reply from Mail may already have sent. Check it in Mail first.";
  if (saved?.native) return undefined;
  if (saved?.saving) return "Mail is still saving your reply. Try again in a moment.";
  const known = seen.saved ?? seen.over;
  if (known === undefined ? !saved || saved.text.trim() === text : saved?.version === known) return undefined;
  return "Your reply changed in Mail. Check it, then send.";
}

/**
 * The reply he has begun in a conversation and not sent, one for each, so Home offers what he wrote last instead of
 * what Remy suggested before it. By the mailbox's hash, as in a feed item's id, and Gmail's conversation id.
 */
export class SavedReplies {
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS feed_saved (mailbox TEXT NOT NULL, thread TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL,
      person TEXT, draft TEXT, native INTEGER NOT NULL DEFAULT 0, saving INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (mailbox, thread))`);
  }

  any(mailbox: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_saved WHERE mailbox = ? LIMIT 1", mailbox).toArray().length > 0;
  }

  find(mailbox: string, thread: string): SavedReply | undefined {
    const row = this.sql.exec("SELECT version, text, person, draft, native, saving FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread).toArray()[0];
    if (!row) return undefined;
    const version = Number(row.version);
    return { version, text: String(row.text), ...(row.person == null ? {} : { to: String(row.person) }), ...(row.draft == null ? {} : { draft: String(row.draft) }),
      native: Boolean(Number(row.native)), saving: Boolean(Number(row.saving)) && this.now() - version < SAVING_MS };
  }

  /** Mail is about to save this reply: from here on it's what he wrote last. Returns its version, for `saved`. */
  saving(mailbox: string, thread: string, mail: MailCompose): number {
    this.sql.exec("DELETE FROM feed_saved WHERE version < ?", this.now() - KEPT_MS);
    const plain = mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files && mail.text.length <= TEXT_MAX && mail.text.trim();
    const before = this.find(mailbox, thread);
    return this.put(mailbox, thread, { text: plain ? mail.text : "", to: plain ? mail.to[0].toLowerCase() : undefined, draft: mail.draft ?? before?.draft, native: false, saving: true });
  }

  /** Gmail answered that save, with the draft it's in unless it failed. */
  saved(mailbox: string, thread: string, version: number, draft?: string): void {
    this.sql.exec("UPDATE feed_saved SET saving = 0, draft = COALESCE(?, draft) WHERE mailbox = ? AND thread = ? AND version = ?", draft ?? null, mailbox, thread, version);
  }

  /** What a fresh read of the conversation says of his drafts in it: one he wrote or changed in Gmail is only pointed to, and one that's gone is forgotten. */
  seen(mailbox: string, thread: string, drafts: string[], since: number, same: (copy: string, text: string) => boolean): void {
    const row = this.find(mailbox, thread);
    if (row && (row.saving || row.version > since - LISTED_MS)) return;
    if (!drafts.length) return this.gone(mailbox, thread);
    if (!row || (row.text && !drafts.some((copy) => same(copy, row.text)))) this.put(mailbox, thread, { text: "", native: true, saving: false });
  }

  /** He threw this draft away. */
  discarded(mailbox: string, draft: string): void {
    this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ? AND draft = ?", mailbox, draft);
  }

  /** The conversation has no unsent reply any more. */
  gone(mailbox: string, thread: string): void {
    this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread);
  }

  /** A mailbox was removed, or Gmail altogether. */
  drop(mailbox?: string): void {
    if (mailbox) this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ?", mailbox);
    else this.sql.exec("DELETE FROM feed_saved");
  }

  private put(mailbox: string, thread: string, reply: Omit<SavedReply, "version">): number {
    const version = Math.max(this.now(), (this.find(mailbox, thread)?.version ?? 0) + 1);
    this.sql.exec("INSERT OR REPLACE INTO feed_saved (mailbox, thread, version, text, person, draft, native, saving) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      mailbox, thread, version, reply.text, reply.to ?? null, reply.draft ?? null, Number(reply.native), Number(reply.saving));
    return version;
  }
}
