import type { AccountRoute } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { isGmailRow } from "./gmail-metadata.ts";
import type { MailCompose } from "./mail-contract.ts";
import type { MailHost } from "./mail-desk.ts";
import type { MailOutbox } from "./mail-outbox.ts";
import { addresses, htmlText, type MailRun, type Raw } from "./mail-read.ts";

export interface Mailboxes {
  activeAccount?(route: AccountRoute, signal: AbortSignal, verifyOwner: boolean): Promise<boolean>;
  gmailLabelFields?(tool: string, signal: AbortSignal): Promise<string[]>;
  activeAccounts(signal?: AbortSignal): Promise<AccountRoute[]>;
  execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: AccountRoute): Promise<unknown>;
  upload(tool: string, file: { app: string; name: string; mime: string; md5: string }): Promise<{ key: string; url: string; headers?: Record<string, string> }>;
}

const text = (value: unknown) => typeof value === "string" ? value : "";
const exactAddress = (value: string) => addresses(value)[0]?.email === value && !/\p{Cc}/u.test(value);

export const REVIEW_SENDER = "Check the sending address and review the email again before sending.";

export async function confirmedSender(run: MailRun, signal?: AbortSignal) {
  const [sendAs, profile] = await Promise.all([
    run("GMAIL_LIST_SEND_AS", {}, signal) as Promise<Raw>,
    run("GMAIL_GET_PROFILE", {}, signal) as Promise<Raw>,
  ]);
  const rows = sendAs?.sendAs ?? sendAs?.send_as;
  const primary = text(profile?.emailAddress ?? profile?.email_address).trim();
  if (!exactAddress(primary) || !Array.isArray(rows) || !rows.every(isGmailRow)) throw new Refusal(REVIEW_SENDER);
  if (rows.some((one) => (one.isDefault !== undefined && typeof one.isDefault !== "boolean")
    || (one.isPrimary !== undefined && typeof one.isPrimary !== "boolean")
    || (one.isPrimary && one.sendAsEmail !== primary))) throw new Refusal(REVIEW_SENDER);
  const defaults = rows.filter((one) => one.isDefault === true);
  const sender = defaults.length === 1 ? defaults[0]
    : rows.length === 1 && rows[0].isPrimary === true && rows[0].isDefault === undefined ? rows[0] : undefined;
  const address = text(sender?.sendAsEmail).trim();
  if (!exactAddress(address) || (sender?.verificationStatus !== undefined && sender.verificationStatus !== "accepted")) throw new Refusal(REVIEW_SENDER);
  return { address, primary, signature: htmlText(text(sender?.signature)).slice(0, 2000) };
}

export function senderFetch(write: typeof fetch, read: typeof fetch): typeof fetch {
  let endpoint: string | undefined;
  return async (input, init) => {
    const url = String(input);
    if (!url.endsWith("/execute")) return read(input, init);
    const tool = typeof init?.body === "string" && JSON.parse(init.body).tool_slug;
    if (tool === "GMAIL_SEND_EMAIL" && !endpoint) {
      endpoint = url;
      return write(input, init);
    }
    if (url !== endpoint || (tool !== "GMAIL_GET_PROFILE" && tool !== "GMAIL_LIST_SEND_AS")) throw new Refusal(REVIEW_SENDER);
    return read(input, init);
  };
}

export class AgentSenders {
  private readonly senders = new Map<string, { mail: MailCompose; primary: string; from: string; signal?: AbortSignal }>();

  async send(outbox: MailOutbox, mail: MailCompose, primary: string, from: string, signal?: AbortSignal) {
    if (this.senders.has(mail.key)) return outbox.sendNow(mail);
    this.senders.set(mail.key, { mail, primary, from, signal });
    try { return await outbox.sendNow(mail); }
    finally { this.senders.delete(mail.key); }
  }

  async apps(host: MailHost, route: AccountRoute, mail: MailCompose, before?: () => void) {
    const review = this.senders.get(mail.key);
    if (!host.sendingAs || !review || JSON.stringify(review.mail) !== JSON.stringify(mail)) throw new Refusal(REVIEW_SENDER);
    const current = () => {
      if (review.signal?.aborted || this.senders.get(mail.key) !== review) throw new Refusal(REVIEW_SENDER);
      before?.();
      return true;
    };
    const verify = async (signal?: AbortSignal): Promise<boolean> => {
      if (!apps) throw new Refusal(REVIEW_SENDER);
      current();
      const stop = signal && review.signal ? AbortSignal.any([signal, review.signal]) : signal ?? review.signal;
      const read: MailRun = (tool, args, abort) => apps.execute(tool, args, abort, route);
      const sender = await confirmedSender(read, stop).catch(() => undefined);
      if (!sender || sender.primary !== review.primary || sender.address !== review.from || stop?.aborted) throw new Refusal(REVIEW_SENDER);
      return current();
    };
    const apps = await host.sendingAs(current, verify);
    return apps;
  }
}
