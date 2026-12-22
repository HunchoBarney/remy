import { same } from "./feed.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { addresses, type MailRun, messageAt, messageId, threadId } from "./mail-read.ts";

/** How far before a send Gmail's copy may be stamped, for clocks that disagree. A copy that early may be this send or an older email, so it proves nothing. */
const SLACK_MS = 2 * 60_000;
type Raw = Record<string, any>;

export interface SentMail { to: string[]; cc?: string[]; bcc?: string[]; text: string }
/** An email in Gmail's Sent that may be the one that was sent. Only a `sure` one can prove it went. */
export interface SentCopy { id?: string; thread?: string; at: number; sure: boolean }

/** Gmail stamps some mail to the second, so a send is as old as the second it was in. */
export const sendSecond = (at: number) => Math.floor(at / 1000) * 1000;

const headersOf = (raw: Raw): Raw[] => [raw.payload?.headers, raw.headers].find((list) => Array.isArray(list) && list.length) ?? [];

/** Whether it went to the people he sent to: undefined when only some of them match, or Gmail doesn't say. */
function toThem(raw: Raw, mail: SentMail): boolean | undefined {
  const headers = headersOf(raw);
  const went = (name: "to" | "cc" | "bcc") => {
    const said = headers.filter((one) => String(one?.name).toLowerCase() === name).map((one) => one.value);
    return new Set(addresses(said.length ? said : raw[name]).map(({ email }) => email.toLowerCase()));
  };
  const to = went("to");
  const wanted = new Set(mail.to.map((one) => one.toLowerCase()));
  if (to.size && ![...to].some((one) => wanted.has(one))) return false;
  const all = (["to", "cc", "bcc"] as const).every((name) => {
    const [is, meant] = [went(name), new Set((mail[name] ?? []).map((one) => one.toLowerCase()))];
    return is.size === meant.size && [...is].every((one) => meant.has(one));
  });
  return all || undefined;
}

/** The emails in `rows` that may be what he sent at `since`, oldest first. `after`: when the email it answers came, by Gmail's own clock. */
export async function sentCopies(run: MailRun, rows: Raw[], mail: SentMail, since: number, after = 0): Promise<SentCopy[]> {
  const found = await Promise.all(rows.map(async (row): Promise<SentCopy[]> => {
    const at = messageAt(row);
    if (!gmailLabels(row).has("SENT") || at <= after || at < since - SLACK_MS || (mail.text.trim() && !same(row.messageText ?? row.preview?.body, mail.text)) || toThem(row, mail) === false) return [];
    const id = messageId(row);
    // A list leaves out who else it went to.
    const whole = headersOf(row).length || !id ? row : { ...row, payload: (await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "metadata" }) as Raw | null)?.payload };
    const them = toThem(whole, mail);
    return them === false ? [] : [{ ...(id ? { id } : {}), ...(threadId(row) ? { thread: threadId(row) } : {}), at, sure: them === true && at >= sendSecond(since) }];
  }));
  return found.flat().sort((a, b) => a.at - b.at);
}
