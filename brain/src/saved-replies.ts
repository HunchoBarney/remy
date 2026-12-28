import type { MailCompose, MailOutState } from "./mail-contract.ts";
import type { UnsentDraft } from "./mail-read.ts";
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
/** How long a reply that is over is remembered: longer than a Mac keeps words he hasn't sent (90 days). */
const OVER_MS = 100 * 24 * 60 * 60_000;
/** What an agent's draft is kept under until he writes in it himself. */
export const AGENT_DRAFT = "agent-";

export interface SavedReply {
  reviewed?: UnsentDraft;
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
  /** The feed item Home sent this reply for without Gmail saying whether it went, whatever he has written since. */
  tried?: string;
  triedHere?: boolean;
  /** What Gmail's copy may say while it is still this one, his last words first. None for a row from before they were kept. */
  copies: string[];
  revisions?: (Omit<UnsentDraft, "text"> & { beside?: UnsentDraft; savedVersion?: number; updated?: boolean })[];
  /** The message in Mail it was saved from. */
  composer?: string;
}

export const UNSURE_AGE = 7 * 24 * 60 * 60_000;

/** Why a reply is over, as feed_over's `refused` counts them. */
const WHY = ["sent", "refused", "discarded"] as const;
type Why = typeof WHY[number];

/** A reply that is over: it went, or he sent another instead (`refused`). `live` until its Gmail draft is known to be gone. */
export interface OverReply { id: number; thread: string; draft: string; message?: string; to?: string; copies: string[]; refused: boolean; at: number }

/** A reply from Home and what it was made from: the version of his own it is (`saved`, `edited` once he changed it there), or the one he saw and set aside (`over`). */
export interface HomeReply { text: string; saved?: unknown; edited?: unknown; over?: unknown; /** The message in Mail these words are. */ key?: string }

/**
 * Why a reply sent from Home can't go: his own in the same conversation is newer than the one it showed, or already on
 * its way. `shown` is what Home may offer of `saved`. A Home from before saved replies names no version.
 */
export function staleReply(reply: HomeReply, saved: SavedReply | undefined, shown: string | undefined, suggested: string | undefined, waiting: MailOutState | "home" | undefined, target?: string): string | undefined {
  if (waiting === "home") return "Your reply is already on its way.";
  if (waiting === "held" || waiting === "sending") return "Your reply from Mail is already on its way.";
  if (waiting === "failed") return "Your reply in Mail didn't send. Send it again or remove it there first.";
  if (waiting === "unsure") return "Your reply from Mail may already have sent. Check it in Mail first.";
  if (waiting === "sent") return "You just answered this from Mail. Check the conversation first.";
  if (saved?.state === "saving") return "Mail is still saving your reply. Try again in a moment.";
  if (saved && (saved.state === "native" ? saved.revisions?.some((one) => one.copied) : (saved.state === "saved" || saved.draft) && (!saved.to || (target && saved.to !== target.toLowerCase())))) return "Review your unsent reply in Mail before sending.";
  const same = shown?.trim() === reply.text;
  const fits = reply.key !== undefined && saved?.composer === reply.key && saved.state !== "native" ? true
    : reply.over !== undefined ? reply.over === saved?.version
    : reply.saved !== undefined ? reply.saved === saved?.version && shown !== undefined && (same || reply.edited === true)
    : !saved || same || (saved.state === "native" && !saved.replaced && reply.text !== suggested?.trim());
  return fits ? undefined : "Your reply changed in Mail. Check it, then send.";
}

const words = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
/** The email a reply answers, quoted under a dated line to the very end: anything he wrote below that isn't part of it. */
const QUOTED = /\n *On (?=[^\n]*\d)[^\n]{1,300}wrote: *(?:\n *(?:>[^\n]*)?)*$/;
export const quotedDraft = (copy: string, text: string) => {
  const body = copy.replace(/\r\n/g, "\n");
  return QUOTED.test(body) && body.replace(QUOTED, "").replace(/\n+$/, "") === text.replace(/\r\n/g, "\n");
};
/** Whether a draft in Gmail still says exactly what was saved, also with the email it answers quoted under it. */
export const unchanged = (copy: unknown, text: string) => typeof copy === "string" && [copy, copy.replace(/\r/g, "").replace(/&gt;/g, ">").replace(QUOTED, "")].some((one) => words(one) === words(text));
export function sameNative({ revisions, copies }: SavedReply, drafts: UnsentDraft[]): boolean {
  return revisions?.length === drafts.length && drafts.every(({ id, text, draft, copied, plainTo, bodyIssue }) =>
    id && revisions.some((one, i) => one.id === id && one.bodyIssue === bodyIssue && one.copied === copied && one.plainTo === plainTo && copies[i] === text && (!draft || draft === one.draft)));
}
export function sameBeside(one: UnsentDraft, beside: UnsentDraft): boolean {
  return !one.bodyIssue && !beside.bodyIssue && !!beside.id && one.id === beside.id && one.text === beside.text && one.copied === beside.copied
    && one.plainTo === beside.plainTo && (!one.draft || !beside.draft || one.draft === beside.draft);
}
export function savedSource(row: SavedReply, mail: MailCompose, base?: number, purpose: "save" | "send" = "send"): MailCompose | undefined {
  const first = row.revisions?.[0];
  if (row.state !== "saved" || row.version !== base || !row.to || !row.draft || !first?.id || first.draft !== row.draft
    || !row.text || row.copies[0] !== row.text || mail.opened_kept !== undefined
    || !mail.shown?.length || mail.seen || mail.draft_files || mail.files?.length || mail.opened_files !== undefined
    || mail.opened_people !== undefined || mail.opened_cc !== undefined || mail.opened_uploads !== undefined) return;
  if (mail.draft && mail.draft !== row.draft) return;
  if (mail.opened !== undefined && (!mail.draft || mail.opened !== first.id)) return;
  if (purpose === "send" && mail.draft && !mail.opened) return;
  return { ...mail, to: [row.to], cc: [], bcc: [] };
}
export function reviewable(row: SavedReply, to?: string): string | undefined {
  const copy = row.copies[0];
  if (row.state === "native" && row.revisions?.length === 1 && row.revisions[0].id && to && row.revisions[0].plainTo === to.toLowerCase()
    && copy && copy.length <= TEXT_MAX && !unchanged(copy, "")) return copy;
}
/** Whether a draft with these words, and this id if Gmail gave one, is the reply that is over. */
export const isOver = (over: OverReply, { id, draft, text, plainTo, bodyIssue }: UnsentDraft) =>
  !bodyIssue && (!over.to || over.to === plainTo) && id === over.message && (!draft || draft === over.draft) && over.copies.some((copy) => unchanged(text, copy));

/**
 * The reply he has begun in a conversation and not sent, one for each, so Home offers what he wrote last instead of
 * what Remy suggested before it. By the mailbox's hash, as in a feed item's id, and Gmail's conversation id.
 */
export class SavedReplies {
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS feed_saved (mailbox TEXT NOT NULL, thread TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL,
      person TEXT, draft TEXT, composer TEXT, state TEXT NOT NULL, since INTEGER NOT NULL, tried TEXT, PRIMARY KEY (mailbox, thread))`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_saved') WHERE name = 'copies'").toArray().length) sql.exec("ALTER TABLE feed_saved ADD COLUMN copies TEXT");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_saved') WHERE name = 'tried_here'").toArray().length) sql.exec("ALTER TABLE feed_saved ADD COLUMN tried_here INTEGER");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_saved') WHERE name = 'revisions'").toArray().length) sql.exec("ALTER TABLE feed_saved ADD COLUMN revisions TEXT");
    sql.exec(`CREATE TABLE IF NOT EXISTS feed_over (id INTEGER PRIMARY KEY, mailbox TEXT NOT NULL, thread TEXT NOT NULL, draft TEXT, composer TEXT,
      person TEXT, copies TEXT NOT NULL, refused INTEGER NOT NULL, live INTEGER NOT NULL, at INTEGER NOT NULL)`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_over') WHERE name = 'message'").toArray().length) sql.exec("ALTER TABLE feed_over ADD COLUMN message TEXT");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_made (draft TEXT PRIMARY KEY, message TEXT NOT NULL, remys INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  /**
   * This draft was saved from here as `message`; changed in Gmail, it's another one. Remy wrote it for him in Chat, or gave
   * one new words (`again`, which stays whose it was), or an agent did, unless it holds his own words (`saved`).
   */
  made(draft: string, message: string, how: "written" | "again" | "agent" | "saved"): void {
    this.sql.exec("DELETE FROM feed_made WHERE at < ?", this.now() - OVER_MS);
    if (how === "again") this.sql.exec("UPDATE feed_made SET message = ?, at = ? WHERE draft = ?", message, this.now(), draft);
    else this.sql.exec("INSERT OR REPLACE INTO feed_made (draft, message, remys, at) VALUES (?, ?, ?, ?)", draft, message, { written: 1, agent: 2, saved: 0 }[how], this.now());
  }

  /** The drafts there that Remy didn't write in Chat, or that he has changed since. */
  notMade<T extends UnsentDraft>(drafts: T[]): T[] {
    return drafts.filter(({ id }) => !this.sql.exec("SELECT 1 FROM feed_made WHERE message = ? AND remys = 1", id).toArray().length);
  }

  messageIn(draft: string | undefined): string | undefined {
    const row = draft === undefined ? undefined : this.sql.exec("SELECT message FROM feed_made WHERE draft = ?", draft).toArray()[0];
    return row && String(row.message);
  }

  private sameRevision(row: SavedReply | OverReply, draft: UnsentDraft): boolean {
    const message = "state" in row ? row.revisions?.[0]?.id : row.message;
    return !!message && message === draft.id && message === this.messageIn(row.draft) && (!draft.draft || draft.draft === row.draft);
  }

  tracked(row: SavedReply | OverReply, draft: UnsentDraft): boolean {
    return !draft.bodyIssue && this.sameRevision(row, draft) && row.copies.some((copy) => unchanged(draft.text, copy));
  }

  active(mailbox: string | undefined, thread: string, drafts: UnsentDraft[]): UnsentDraft[] {
    const over = mailbox === undefined ? [] : this.over(mailbox, thread);
    return drafts.filter((draft) => !this.sql.exec("SELECT 1 FROM feed_made WHERE message = ? AND remys > 0", draft.id).toArray().length && !over.some((one) => isOver(one, draft)));
  }

  his(mailbox: string | undefined, thread: string, drafts: UnsentDraft[], picked = false): UnsentDraft[] {
    const row = mailbox === undefined ? undefined : this.find(mailbox, thread);
    const known = row && (picked || (row.composer?.startsWith(AGENT_DRAFT) && row.state !== "native")) ? row : undefined;
    const his = this.active(mailbox, thread, drafts);
    if (his.some((one) => one.bodyIssue && (row?.state !== "native" || one.bodyIssue === "unread"))) return his;
    if (row?.state === "native") return picked && his.length === 1 && sameNative(row, his) ? [] : his;
    const beside = picked && known?.revisions?.[0]?.beside && his.some((draft) => this.tracked(known, draft)) ? known.revisions[0].beside : undefined;
    return his.filter((draft) => {
      if (beside && sameBeside(draft, beside)) return false;
      if (!known || !this.sameRevision(known, draft) || (known.to && draft.plainTo !== known.to)) return true;
      return !known.copies.some((copy) => unchanged(draft.text, copy) || (known.to && draft.signature && draft.text.slice(0, -draft.signature.length) === copy));
    });
  }

  any(mailbox: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_saved WHERE mailbox = ? LIMIT 1", mailbox).toArray().length > 0;
  }

  find(mailbox: string, thread: string): SavedReply | undefined {
    const row = this.sql.exec("SELECT version, text, person, draft, composer, state, since, tried, tried_here, copies, revisions FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread).toArray()[0];
    if (!row) return undefined;
    const state = row.state === "saving" && this.now() - Number(row.since) >= SAVING_MS ? "failed" : row.state as SavedReply["state"];
    const tried = row.tried == null ? undefined : String(row.tried);
    return { version: Number(row.version), text: state === "failed" ? "" : String(row.text), ...(row.person == null ? {} : { to: String(row.person) }),
      ...(row.draft == null ? {} : { draft: String(row.draft) }), state,
      ...(row.revisions == null ? {} : { revisions: JSON.parse(String(row.revisions)) as SavedReply["revisions"] }),
      ...(state === "native" && row.composer != null ? { replaced: true as const } : {}),
      ...(tried ? { tried: tried.replace(/^=/, ""), triedHere: !!row.tried_here || tried.startsWith("=") } : {}),
      ...(row.composer ? { composer: String(row.composer) } : {}), copies: row.copies != null ? JSON.parse(String(row.copies)) as string[] : row.text ? [String(row.text)] : [] };
  }

  /** Mail is about to save this reply: from here on it's what he wrote last. Returns its version, for `saved`. */
  saving(mailbox: string, thread: string, mail: MailCompose): number {
    const oldest = this.now() - KEPT_MS;
    this.sql.exec("DELETE FROM feed_saved WHERE version < ?", oldest);
    const plain = mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files && mail.text.length <= TEXT_MAX && mail.text.trim();
    const before = this.find(mailbox, thread);
    const prior = before && before.state !== "native" && (before.composer === mail.key || (mail.draft && mail.draft === before.draft)) ? before.revisions : undefined;
    const confirmed = before?.state === "saved" && before.composer === mail.key && mail.draft && mail.draft === before.draft;
    const revisions = confirmed ? prior?.map((one) => ({ ...one, savedVersion: before.version })) : prior;
    const copies = before?.state === "failed" && prior?.[0]?.savedVersion ? before.copies.slice(1) : before?.copies;
    return this.put(mailbox, thread, { text: plain ? mail.text : "", to: plain ? mail.to[0].toLowerCase() : undefined, draft: mail.draft, composer: mail.key, state: "saving",
      revisions, copies: [mail.text, ...(copies ?? [])].slice(0, 5) });
  }

  /** Everything kept of the reply in a conversation, to put back if Gmail doesn't take the one saved over it. */
  row(mailbox: string, thread: string): Record<string, unknown> | undefined {
    return this.sql.exec("SELECT * FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread).toArray()[0];
  }

  /** Gmail didn't take what was saved over `row` as `version`, so he still has that one. With `text`, its draft may say that by now. */
  restore(row: Record<string, unknown>, version: number, text?: string): void {
    const mailbox = String(row.mailbox), thread = String(row.thread);
    const { copies = [], version: now, tried } = this.find(mailbox, thread) ?? {};
    if (now !== version) return;
    const names = Object.keys(row);
    const kept = { ...row, ...(text === undefined ? {} : { copies: JSON.stringify([...copies.slice(1), text]) }) } as Record<string, string | number | null>;
    if (!tried) kept.tried = kept.tried_here = null;
    else if (tried !== String(row.tried).replace(/^=/, "")) { kept.tried = tried; kept.tried_here = null; }
    this.sql.exec(`INSERT OR REPLACE INTO feed_saved (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...names.map((name) => kept[name]));
  }

  /** Gmail answered that save with the draft it's in, or didn't take it. */
  saved(mailbox: string, thread: string, version: number, draft?: string, text?: string, beside?: UnsentDraft, updated = false, receipt?: { draft: string; message: string }): void {
    const id = receipt && receipt.draft === draft && receipt.message === this.messageIn(draft) ? receipt.message : undefined;
    this.sql.exec("UPDATE feed_saved SET state = ?, draft = COALESCE(?, draft), copies = COALESCE(?, copies), revisions = CASE WHEN ? IS NULL THEN revisions ELSE ? END WHERE mailbox = ? AND thread = ? AND version = ?",
      draft ? "saved" : "failed", draft ?? null, draft && text !== undefined ? JSON.stringify([text]) : null, draft ?? null, id ? JSON.stringify([{ id, draft, beside, updated }]) : null, mailbox, thread, version);
  }

  updated(mailbox: string, thread: string, mail: MailCompose, receipt: { draft: string; message: string }): number | undefined {
    const prior = this.find(mailbox, thread);
    if (!mail.opened || prior?.state !== "saved" || prior.version !== mail.base || prior.revisions?.[0]?.id !== mail.opened
      || !mail.draft || mail.draft !== prior.draft || receipt.draft !== mail.draft || this.messageIn(mail.draft) !== receipt.message) return;
    const version = this.saving(mailbox, thread, mail);
    this.saved(mailbox, thread, version, mail.draft, mail.text, prior.revisions?.[0]?.beside, true, receipt);
    return version;
  }

  /** What a fresh read of the conversation says of his drafts in it: one he wrote or changed in Gmail is only pointed to, and one that's gone is forgotten. */
  seen(mailbox: string, thread: string, all: UnsentDraft[], since: number): void {
    const over = this.over(mailbox, thread);
    const row = this.find(mailbox, thread);
    const drafts = all.filter((draft) => !over.some((one) => isOver(one, draft)));
    for (const one of over) if (one.at < since - LISTED_MS && !all.some((draft) => isOver(one, draft))) this.settled(one.id);
    const saved = row?.revisions?.[0]?.id;
    const changed = (row?.state === "saved" || row?.state === "failed") && (saved || row.draft) && drafts.length && drafts.every((draft) => draft.id && !this.sameRevision(row, draft));
    if (row && (row.state === "saving" || (!changed && (row.state !== "native" || !drafts.length) && row.version > since - LISTED_MS))) return;
    if (!drafts.length) return row?.state === "failed" && row.version > since - LOST_MS ? undefined : this.gone(mailbox, thread);
    if (row && (row.state === "native" ? sameNative(row, drafts) : !changed && (!row.copies.length || drafts.some(({ text }) => row.copies.some((copy) => unchanged(text, copy)))))) return;
    const one = drafts[0], before = row?.revisions?.[0];
    if (row && before && !before.draft && drafts.length === 1 && one.draft && !one.bodyIssue && !one.copied
      && before.signature === one.signature && reviewable(row, one.plainTo) && sameNative(row, [{ ...one, draft: undefined }])
      && !this.sql.exec("SELECT 1 FROM feed_made WHERE message = ?", one.id).toArray().length) {
      this.sql.exec("UPDATE feed_saved SET revisions = ? WHERE mailbox = ? AND thread = ? AND version = ? AND state = 'native'",
        JSON.stringify([{ ...before, draft: one.draft }]), mailbox, thread, row.version);
      return;
    }
    this.put(mailbox, thread, { text: "", composer: row && "", state: "native", copies: drafts.map(({ text }) => text), revisions: drafts.map(({ text: _, ...revision }) => revision) });
  }

  /** He is throwing this draft away. Home can't send it from here on; call the answer with whether it went. A message that is on its way (`sending`) goes on without the draft. */
  discarding(mailbox: string, draft: string, sending: (key: string) => boolean, native?: { thread: string; id: string }): (went: boolean, text?: string) => { thread: string; key?: string } | undefined {
    const row = this.sql.exec("SELECT thread, version, state, composer FROM feed_saved WHERE mailbox = ? AND draft = ?", mailbox, draft).toArray()[0];
    if (!row) return (went, text) => {
      if (!went) return;
      if (native) this.removeNative(mailbox, native.thread, draft, native.id);
      this.finish(mailbox, "", { draft, copies: text === undefined ? [] : [text] }, "discarded");
      return { thread: "" };
    };
    const its = [mailbox, String(row.thread), Number(row.version)] as const;
    this.sql.exec("UPDATE feed_saved SET state = 'saving', since = ? WHERE mailbox = ? AND thread = ? AND version = ?", this.now(), ...its);
    return (went) => {
      if (went) {
        const saved = this.find(mailbox, its[1]);
        this.gone(...its);
        if (saved?.version === its[2] && !sending(saved.composer ?? "")) this.finish(mailbox, its[1], saved, "discarded");
      } else this.sql.exec("UPDATE feed_saved SET state = ? WHERE mailbox = ? AND thread = ? AND version = ?", String(row.state), ...its);
      return went ? { thread: its[1], ...(row.composer ? { key: String(row.composer) } : {}) } : undefined;
    };
  }

  private removeNative(mailbox: string, thread: string, draft: string, id: string): void {
    const row = this.find(mailbox, thread);
    if (row?.state !== "native" || !row.revisions || row.revisions.length !== row.copies.length) return;
    const index = row.revisions.findIndex((one) => one.id === id && (!one.draft || one.draft === draft));
    if (index < 0) return;
    if (row.revisions.length === 1) return this.gone(mailbox, thread, row.version);
    row.revisions.splice(index, 1);
    row.copies.splice(index, 1);
    this.sql.exec("UPDATE feed_saved SET revisions = ?, copies = ?, composer = '', version = version + 1 WHERE mailbox = ? AND thread = ? AND version = ?",
      JSON.stringify(row.revisions), JSON.stringify(row.copies), mailbox, thread, row.version);
  }

  /** The conversation has no unsent reply any more, or none of this `version`. */
  gone(mailbox: string, thread: string, version?: number): void {
    this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ? AND thread = ? AND version = COALESCE(?, version)", mailbox, thread, version ?? null);
  }

  sent(mailbox: string, thread: string, mail: MailCompose): SavedReply | undefined {
    const row = this.find(mailbox, thread);
    if (!mail.opened || !mail.draft || row?.state !== "saved" || row.version !== mail.base || row.draft !== mail.draft
      || row.revisions?.[0]?.id !== mail.opened || (!mail.draft_files && this.messageIn(mail.draft) !== mail.opened)) return;
    this.end(mailbox, thread, row, mail);
    return row;
  }

  /**
   * This saved reply is over: `mail` went, which was this one or took its place. Nothing shows it from here on, whatever
   * Gmail still has. A native draft isn't retired by its words.
   */
  end(mailbox: string, thread: string, row: SavedReply, mail: Pick<MailCompose, "text"> & { to?: string[] }): void {
    this.gone(mailbox, thread, row.version);
    if (!row.copies.length || row.state === "native") return;
    this.finish(mailbox, thread, row, unchanged(row.copies[0], mail.text) ? "sent" : "refused");
  }

  /** A message went that nothing here was kept of, and its Gmail draft with it. */
  went(mailbox: string, { thread = "", key, text }: Pick<MailCompose, "thread" | "key" | "text">, draft: string): void {
    this.finish(mailbox, thread, { draft, composer: key, copies: [text] }, "sent");
    this.deleted(draft);
  }

  /** Remembers a reply that is over. One he discarded is gone from Gmail already. */
  private finish(mailbox: string, thread: string, { draft, composer, to, copies, revisions }: Pick<SavedReply, "draft" | "composer" | "to" | "copies" | "revisions">, why: Why): void {
    this.sql.exec("DELETE FROM feed_over WHERE at < ?", this.now() - OVER_MS);
    this.sql.exec("INSERT INTO feed_over (mailbox, thread, draft, composer, person, copies, refused, live, at, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      mailbox, thread, draft ?? null, composer || null, to ?? null, JSON.stringify(copies), WHY.indexOf(why), why === "discarded" ? 0 : 1, this.now(), revisions?.[0]?.id ?? null);
  }

  /** The replies that are over and whose Gmail draft may still be there, in one conversation or the whole mailbox. */
  over(mailbox: string, thread?: string): OverReply[] {
    return this.sql.exec("SELECT id, thread, draft, person, copies, refused, at, message FROM feed_over WHERE mailbox = ? AND thread = COALESCE(?, thread) AND live = 1 AND draft IS NOT NULL", mailbox, thread ?? null).toArray().map((row) => ({
      id: Number(row.id), thread: String(row.thread), copies: JSON.parse(String(row.copies)) as string[], refused: Number(row.refused) === 1, at: Number(row.at),
      draft: String(row.draft), ...(row.message == null ? {} : { message: String(row.message) }), ...(row.person == null ? {} : { to: String(row.person) }) }));
  }

  /** Its Gmail draft is gone, says something else by now (`changed`), or has files Home never showed him (`filed`): then it's his again. */
  settled(id: number, how: "gone" | "changed" | "filed" = "gone"): void {
    if (how === "filed") this.sql.exec("DELETE FROM feed_over WHERE id = ?", id);
    else this.sql.exec(`UPDATE feed_over SET live = 0${how === "changed" ? ", draft = NULL" : ""} WHERE id = ?`, id);
  }

  /** This draft is no longer in Gmail. */
  deleted(draft: string): void {
    this.sql.exec("UPDATE feed_over SET live = 0 WHERE draft = ?", draft);
  }

  /** The conversation whose saved reply is in this draft. */
  threadOf(mailbox: string, draft: string): string | undefined {
    const row = this.sql.exec("SELECT thread FROM feed_saved WHERE mailbox = ? AND draft = ?", mailbox, draft).toArray()[0];
    return row && String(row.thread);
  }

  revisionThread(mailbox: string, draft: string, message: string): string | undefined {
    const row = this.sql.exec(`SELECT thread FROM feed_saved, json_each(feed_saved.revisions) AS revision
      WHERE mailbox = ? AND (json_extract(revision.value, '$.draft') = ? OR json_extract(revision.value, '$.id') = ?
      OR json_extract(revision.value, '$.beside.draft') = ? OR json_extract(revision.value, '$.beside.id') = ?) LIMIT 1`,
      mailbox, draft, message, draft, message).toArray()[0];
    return row && String(row.thread);
  }

  /** Whether this draft, or the reply this message in Mail was saved as, is over, and he has saved nothing in it since. */
  ended(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_over WHERE (draft = ? OR composer = ?) AND NOT EXISTS (SELECT 1 FROM feed_saved WHERE draft = ? OR composer = ?) LIMIT 1", id, id, id, id).toArray().length > 0;
  }

  discarded(mailbox: string, draft: string): boolean {
    const row = this.sql.exec("SELECT refused FROM feed_over WHERE mailbox = ? AND draft = ? ORDER BY id DESC LIMIT 1", mailbox, draft).toArray()[0];
    return row?.refused === WHY.indexOf("discarded") && this.ended(draft);
  }

  sentRevision(mailbox: string, thread: string, mail: MailCompose): string | undefined {
    const row = this.sql.exec("SELECT message FROM feed_over WHERE mailbox = ? AND thread = ? AND draft = ? AND composer = ? AND refused = 0 ORDER BY id DESC LIMIT 1",
      mailbox, thread, mail.draft ?? null, mail.key).toArray()[0];
    return row?.message ? String(row.message) : undefined;
  }

  /** Why a window that hasn't heard can't send or save this message: it is one that is over, word for word. */
  overAs(mailbox: string, mail: Pick<MailCompose, "key" | "text" | "thread" | "draft" | "forward">): Why | undefined {
    if (mail.forward || (mail.thread && this.find(mailbox, mail.thread)?.composer === mail.key)) return undefined;
    const row = this.sql.exec("SELECT copies, refused FROM feed_over WHERE mailbox = ? AND (draft = ? OR composer = ?) ORDER BY id DESC", mailbox, mail.draft ?? null, mail.key).toArray()
      .find((one) => (JSON.parse(String(one.copies)) as string[]).some((text) => unchanged(mail.text, text)));
    return row && WHY[Number(row.refused)];
  }

  draftHistory(mailbox: string, mail: MailCompose): "retired" | "active" | undefined {
    if (!mail.thread) return;
    const current = this.find(mailbox, mail.thread);
    if (current && (current.composer === mail.key || (mail.draft && current.draft === mail.draft))) return "active";
    const rows = this.sql.exec("SELECT copies, refused FROM feed_over WHERE mailbox = ? AND thread = ? AND (? IS NULL OR draft = ?) AND composer = ? AND person = ? ORDER BY id DESC LIMIT 2",
      mailbox, mail.thread, mail.draft ?? null, mail.draft ?? null, mail.key, mail.to[0].toLowerCase()).toArray();
    if (rows.length === 1 && WHY[Number(rows[0].refused)] === "sent" && JSON.parse(String(rows[0].copies))[0] === mail.text) return "retired";
    return current ? "active" : undefined;
  }

  /** Home sent this version for `item` and nobody said whether it went. */
  tried(mailbox: string, thread: string, version: number, item: string, here = true): void {
    this.sql.exec("UPDATE feed_saved SET tried = ?, tried_here = ? WHERE mailbox = ? AND thread = ? AND version = ?", item, Number(here), mailbox, thread, version);
  }

  /** It's settled whether that one went. */
  sure(item: string): void {
    this.sql.exec("UPDATE feed_saved SET tried = NULL, tried_here = NULL WHERE tried IN (?, ?)", item, "=" + item);
  }

  /** A mailbox was removed, or Gmail altogether. */
  drop(mailbox?: string): void {
    for (const table of ["feed_saved", "feed_over"]) {
      if (mailbox) this.sql.exec(`DELETE FROM ${table} WHERE mailbox = ?`, mailbox);
      else this.sql.exec(`DELETE FROM ${table}`);
    }
    if (!mailbox) this.sql.exec("DELETE FROM feed_made");
  }

  private put(mailbox: string, thread: string, reply: Omit<SavedReply, "version">): number {
    const now = this.now(), before = this.find(mailbox, thread);
    const version = Math.max(now, (before?.version ?? 0) + 1);
    const tried = before?.tried;
    this.sql.exec("INSERT OR REPLACE INTO feed_saved (mailbox, thread, version, text, person, draft, composer, state, since, tried, copies, revisions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      mailbox, thread, version, reply.text, reply.to ?? null, reply.draft ?? null, reply.composer ?? null, reply.state, now, tried ?? null, JSON.stringify(reply.copies), reply.revisions ? JSON.stringify(reply.revisions) : null);
    return version;
  }
}
