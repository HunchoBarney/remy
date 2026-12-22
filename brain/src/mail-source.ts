import type { ScanRead } from "./bulk.ts";
import type { MailFacts } from "./mail-facts.ts";
import type { MailKind } from "./mail-kind.ts";

export type MailProvider = "gmail" | "outlook";

export interface MailSource {
  app?: MailProvider;
  account: string;
  key: string;
  run: ScanRead;
  multi: boolean;
  allowed?: () => boolean;
}

export interface IncomingMail {
  id: string;
  app?: MailProvider;
  message?: string;
  thread: string;
  from: { name: string; handle?: string; id?: string };
  subject: string;
  text: string;
  /** The message's own text with line breaks, longer than `text`, for local readers only; never sent to a model. */
  body?: string;
  /** What the whole email says, when only its preview is in `text`. */
  facts?: MailFacts;
  at: number;
  canReply: boolean;
  /** What mailKind decided it is; only mail that earns a place in Needs you becomes an IncomingMail. */
  kind?: MailKind;
  labels?: string[];
  account?: string;
  multi?: true;
  url?: string;
}

export const MAIL_DAY_MS = 86_400_000;
export const MAIL_WINDOW_DAYS = 14;
export const MAIL_HISTORY_DAYS = 180;
export const MAIL_SCAN_MS = 35_000;
/** Gmail's rate limit is counted by the minute, so a refused mail read waits longer each time, inside MAIL_SCAN_MS. */
export const MAIL_RETRY_MS: readonly number[] = [1_000, 4_000, 12_000];
export const OUTLOOK_MAIL_CAPABILITY = "mail.outlook.v1";

/** The message's own words, without the quoted thread below them, line breaks kept. */
export const mailWritten = (text: unknown) => String(text ?? "").split(/\r?\n[^\S\n]*(?:On [^\n]{1,200}wrote:|On (?=[^\n]*\d)[^\n]{1,200}\n[^\n]{0,200}wrote:|-{2,}\s*Original Message|>)/)[0].trim();
/** The same, capped for local readers. */
export const mailBody = (text: unknown) => mailWritten(text).slice(0, 8000);
export const ownMail = (text: unknown) => mailBody(text).slice(0, 2000);

export const humanMailSender = (from: { name: string; handle?: string }) =>
  !/^(no-?reply|do-?not-?reply|notifications?|notify|alerts?|mailer-daemon|bounces?|updates?|automated|bot)([+._-][^@]*)?@/i.test(from.handle ?? "")
  && !/\[bot\]$/i.test(from.handle ?? from.name);

export function mailThreadCloser(value: string): boolean {
  const words = value.split(/\s*(?:\bOn\b[\s\S]{1,200}?\bwrote:|-{2,}\s*Original Message)/)[0].trim();
  return /^(thanks|thank you|thx|ty|great|perfect|sounds good|ok|okay|will do|got it|cheers|appreciate it|awesome|nice)\b[\s\S]{0,40}$/i.test(words) && !words.includes("?");
}
