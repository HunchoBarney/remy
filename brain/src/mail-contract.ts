/** What one email is (mail-kind.ts decides). This file imports nothing, so Home can use its types without the brain's packages. */
export type MailKind =
  | "person" | "travel" | "event" | "appointment" | "bill" | "renewal" | "delivery" | "invite" | "account"
  | "promotion" | "newsletter" | "notification" | "outreach";

/**
 * The Mail view's messages between Home and the brain. Home shows Mail only when the brain lists `MAIL_CAPABILITY` in
 * `features`. Mail is read from Gmail when Home asks and passed on: the brain keeps none of it, except a message he
 * pressed Send on, which waits in storage until Gmail takes it.
 */
export const MAIL_CAPABILITY = "mail.v1";
/** A conversation has one reply he hasn't sent, wherever he writes it: drafts take a `base`, Home's replies a `key`, and `over` and `changed` are answered. */
export const ONE_DRAFT = "mail.one_draft";
export const DRAFT_INCOMING = "Check the latest message in this conversation before saving.";
export const DRAFT_CHANGED = "You changed this draft somewhere else. Open it again to check it, then send";
/** Why a reply that is over can't be sent or saved. */
export const OVER_ERROR: Record<"refused" | "sent" | "discarded", string> = { refused: "You sent another reply instead of this one", sent: "You already sent this", discarded: "You discarded this draft" };

export interface MailAddress { name: string; email: string }
/** `id` is Gmail's: INBOX, SENT, STARRED, DRAFT, SPAM, TRASH, or Label_12 for one he made. */
export interface MailLabel { id: string; name: string; kind: "system" | "user"; unread?: number }
/** One connected mailbox. `key` is the connection's key in `apps[].accounts`, never the provider's own id. */
export interface MailAccount {
  key: string;
  address?: string;
  name?: string;
  /** Gmail's own signature as plain text, which Gmail adds below what he writes. */
  signature?: string;
  labels: MailLabel[];
  labelsFor?: string | null;
  absentLabels?: string[];
  error?: string;
}

/** What Remy's mail sorting says of a conversation. It only ever adds to a row; it never hides one. */
export interface MailSort {
  kind: MailKind;
  /** Whether it deserves an answer from him; absent for a person's mail he hasn't answered until Remy has judged it. */
  reply?: "yes" | "no" | "maybe";
  /** Absent while it isn't known whether he has answered it. */
  matters?: boolean;
  why?: string;
  due?: number;
}

/** One conversation in a list. The same one can be on two pages: join them by `account` and `id`. */
export interface MailRow {
  id: string;
  account: string;
  subject: string;
  /** Who wrote in it, oldest first, him included as `you`; for his own mail, who it went to. */
  people: (MailAddress & { you?: true; to?: true })[];
  snippet: string;
  at: number;
  unread: boolean;
  starred: boolean;
  labels: string[];
  /** The ids of its messages on this page, oldest first. */
  messages: string[];
  files?: true;
  draft?: true;
  sort?: MailSort;
}

/** Which conversations: a label's, a Gmail search's, or a search inside a label. */
export interface MailView { label?: string; query?: string }

/** One mailbox's part of a list. A mailbox that fails says so here, and the others still arrive. */
export interface MailPage {
  account: string;
  rows: MailRow[];
  /** Gmail's cursor for the next page; none at the end. */
  next?: string;
  error?: string;
}

export interface MailFile { id: string; name: string; mime: string; size?: number }
export interface MailMessage {
  id: string;
  from: MailAddress & { you?: true };
  to: MailAddress[];
  cc: MailAddress[];
  bcc?: MailAddress[];
  /** Where a reply goes when it isn't `from`. */
  reply_to?: MailAddress[];
  at: number;
  labels: string[];
  snippet: string;
  /** Exactly as it was sent, unsafe until Home cleans it. */
  html?: string;
  text?: string;
  files: MailFile[];
  /** Pictures the HTML shows by `cid:`, by content id. */
  inline?: Record<string, MailFile>;
  /** The body was left out to keep the answer small: ask for it with mail.body. */
  more?: true;
  /** How many recipients were left out too, in a conversation with very many: mail.body has them all, so ask before replying to everyone. */
  hidden?: number;
  /** The body was longer than Remy shows. */
  clipped?: true;
  /** A draft: its Gmail draft id, which mail.send and mail.draft.* take as `draft`; "" when Gmail didn't say. */
  draft?: string;
}
export interface MailThread { id: string; account: string; subject: string; labels: string[]; messages: MailMessage[]; /** Its oldest messages that didn't fit in one answer. */ older?: number; sort?: MailSort; /** Every message there was when it was read, those left out here too. A reply sends them back as `shown`. */ seen?: string[]; /** The version of the reply he has begun here, when there is one: what he saves next builds on it. */ saved?: number; /** The Gmail draft that reply is in, among the others here. */ saved_draft?: string; saved_opened?: string }

export type LabelEdit =
  | { kind: "create"; name: string; threads: string[] }
  | { kind: "rename"; label: string; before: string; name: string }
  | { kind: "delete"; label: string; before: string }
  | { kind: "apply" | "remove"; label: string; before: string; threads: string[] };

/** `untrash` and `not_spam` put it back in the inbox. */
export type MailChange = "archive" | "inbox" | "read" | "unread" | "star" | "unstar" | "trash" | "untrash" | "spam" | "not_spam" | { label: string; on: boolean };

/** A file ready to send: `key` is where Composio holds the bytes, which go there from the Mac and never through the brain. */
export interface MailUpload { key: string; name: string; mime: string; size: number }
export interface MailCompose {
  /** Made by Home once per message, so sending the frame twice can't send the mail twice. A message he took back with Undo needs a new one; one that failed keeps its own. */
  key: string;
  account: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  /** `text` is all he saw go, his signature included, so Gmail adds none. */
  signed?: true;
  /** Replies in this conversation. */
  thread?: string;
  /** The messages `thread` had when he agreed to this reply. With another there by the time it goes, it isn't sent. */
  seen?: string[];
  /** The same for a reply he wrote in Mail: the messages `thread` had on his screen. */
  shown?: string[];
  /** Forwards this message, its files included. */
  forward?: string;
  files?: MailUpload[];
  /** The Gmail draft it was saved as, deleted once it's sent. */
  draft?: string;
  opened?: string;
  updated_from?: { opened: string; base?: number; tracked: boolean };
  opened_cc?: string[] | string;
  opened_people?: { to: string[]; bcc: string[] } | string;
  opened_files?: number;
  opened_uploads?: MailUpload[] | string;
  opened_kept?: MailFile[] | string;
  /** On mail.send, the version of the conversation's reply these words build on. A later one from another window stays. */
  base?: number;
  /** Sends the files that draft already has in Gmail, as they are there. Not together with `files`, which would replace them. */
  draft_files?: true;
}
/** held: Undo works until `due`. unsure: Gmail never answered, so it may have sent; sending again is his call. */
export type MailOutState = "held" | "sending" | "sent" | "failed" | "unsure";
export interface MailOut {
  key: string;
  account: string;
  state: MailOutState;
  to: string[];
  subject: string;
  /** The conversation it's in: the one it answers, or the new one once it's sent. */
  thread?: string;
  due?: number;
  at: number;
  error?: string;
  /** What he wrote, while it can still be edited: held, failed or unsure. */
  compose?: MailCompose;
  /** `compose` was left out to keep the answer small: ask for it with mail.outbox.item. */
  more?: true;
}

export interface MailEventDraft { title: string; start?: number; end?: number; all_day?: boolean; place?: string; notes?: string; guests?: string[] }
export interface MailTaskDraft { title: string; notes?: string; due?: number }
/** What Remy made from a conversation. Nothing here has been sent or saved anywhere. */
export type MailHelp =
  | { kind: "summary"; summary: string; points: string[]; asks: string[] }
  | { kind: "reply"; text: string }
  | { kind: "event"; event: MailEventDraft | null }
  | { kind: "task"; task: MailTaskDraft };

export type GmailReview = {
  subject?: string;
  checkOnly?: true;
  cc?: string[];
  bcc?: string[];
  files?: MailFile[];
  signature?: string;
  ticket: string;
  from: string;
  to: string[];
  messages: { id: string; from: string; text: string; sent: boolean; at: number }[];
};

export type MailRequest =
  | { type: "mail.accounts"; id: string; checks?: { account: string; label: string }[] }
  | { type: "mail.list"; id: string; accounts?: string[]; view: MailView; /** By account: only the mailboxes named here are read, each from its cursor. */ cursors?: Record<string, string> }
  | { type: "mail.thread"; id: string; account: string; thread: string; resume?: { key: string; draft: string; opened: string; base?: number } }
  | { type: "mail.body"; id: string; account: string; message: string }
  | { type: "mail.file"; id: string; account: string; message: string; file: MailFile; /** A small picture's bytes as a data: URL instead of a link. */ inline?: true }
  | { type: "mail.label"; id: string; account: string; address: string; edit: LabelEdit }
  | { type: "mail.change"; id: string; account: string; threads: string[]; change: MailChange }
  | { type: "mail.review"; id: string; compose: MailCompose; draftHeaders?: true }
  | { type: "mail.submit"; id: string; compose: MailCompose; ticket: string; hold?: number }
  | { type: "mail.review.cancel"; id: string; ticket: string }
  | { type: "mail.send"; id: string; compose: MailCompose; /** How long Undo works, in ms. */ hold?: number }
  | { type: "mail.unsend"; id: string; key: string }
  /** `keys`: messages he pressed Send on that Home never heard about. */
  | { type: "mail.outbox"; id: string; keys?: string[]; check?: string; /** Messages he's writing, by key or Gmail draft, to hear which are over. */ writing?: string[] }
  | { type: "mail.outbox.item"; id: string; key: string }
  | { type: "mail.outbox.clear"; id: string; key: string }
  /** `base`: the version of the conversation's reply these words build on, 0 when there was none. With another there by now, nothing is saved. */
  | { type: "mail.draft.save"; id: string; compose: MailCompose; base?: number; replaces?: { draft: string; opened: string } }
  | { type: "mail.draft.discard"; id: string; account: string; draft: string | { id: string; opened: string }; opened?: string }
  | { type: "mail.upload"; id: string; account: string; name: string; mime: string; md5: string; size: number }
  | { type: "mail.help"; id: string; account: string; thread: string; kind: MailHelp["kind"]; /** What he wants the reply to say, in his words. */ note?: string };

/** What the brain answers. A request that failed gets `{ type: "error", id, error }` like every other one. */
export type MailAnswer =
  | { type: "mail.review"; id: string; review: GmailReview }
  | { type: "mail.accounts"; id: string; accounts: MailAccount[] }
  /** One per mailbox as it arrives, `left` counting down to 0. With no mailbox connected: one with no page. */
  | { type: "mail.page"; id: string; page?: MailPage; left: number }
  | { type: "mail.thread"; id: string; thread: MailThread; uploads?: { id: string; count: number; original: string } }
  | { type: "mail.body"; id: string; message: MailMessage }
  /** `url` is an https link, or a data: URL for a picture asked for `inline` and for a small file Gmail sent inside the message. */
  | { type: "mail.file"; id: string; name: string; mime: string; url: string }
  | { type: "mail.labelled"; id: string; label: string; done: string[] }
  | { type: "mail.changed"; id: string; done: string[]; failed: { thread: string; error: string }[] }
  /** A draft was discarded. */
  | { type: "ok"; id: string }
  /** Answers a send, an undo, a mail.outbox or a mail.outbox.clear; pushed without an id whenever a message moves on. Newest first. */
  | { type: "mail.outbox"; id?: string; items: MailOut[]; checked?: string; /** Which of the `keys` asked about, or the one just sent, are used up: that message went before, or he dealt with it elsewhere. */ spent?: string[]; /** Which of `writing` are over: he sent them, or another reply instead. */ over?: string[] }
  | { type: "mail.outbox.item"; id: string; item: MailOut }
  /** Pushed, never an answer: a reply he sent from Home is in this conversation now, or, with no `thread`, a new email of his went or was thrown away. `draft` is the one that is over with it, which it was saved as or took the place of, and `key` the message in Mail that was. */
  | { type: "mail.replied"; id?: undefined; account: string; thread: string; draft?: string; key?: string }
  /** `version`: what it is now, for the next `base`. `changed`: nothing was saved, because he has since saved this one somewhere else; no `text` when only Gmail can show it. */
  | { type: "mail.draft"; id: string; draft: string; opened?: string; version?: number; changed?: { version: number; text?: string } }
  | { type: "mail.upload"; id: string; key: string; url: string; headers?: Record<string, string> }
  | ({ type: "mail.help"; id: string } & MailHelp);

/** How long Undo works after Send unless Home asks for another time, and the longest it may ask for. */
export const SEND_HOLD_MS = 8_000;
export const SEND_HOLD_MAX_MS = 30_000;
/** Messages, not conversations, in one mailbox's page. */
export const MAIL_PAGE_SIZE = 50;
