import type { Tool } from "@openai/agents";
import { object, jsonTool } from "./shared.ts";
import { DraftNotStarted, unknownOutcome } from "../apps.ts";
import { Refusal } from "../calendar.ts";
import type { RequestMail } from "../core-contract.ts";
import type { MailCompose, MailMessage } from "../mail-contract.ts";
import { type MailDesk, mailFailure } from "../mail-desk.ts";
import { confirmedSender, REVIEW_SENDER } from "../agent-mail-sender.ts";
import { addresses, draftRecipients, gmailId, htmlText, mailPage, mailSender, mailWords } from "../mail-read.ts";
import { composeOf, MissingDraftReceipt } from "../mail-send.ts";
import { mailWritten } from "../mail-source.ts";
import { AGENT_DRAFT } from "../saved-replies.ts";
import { untrusted } from "../untrusted.ts";

/** What he let this agent do with one app's account; with no `key`, with every account of that app. */
export interface MailGrant { app: string; key?: string; access: "read" | "write" }

/** One conversation he handed to an agent, such as the mail link on the issue it works on. */
export interface MailGiven { account: string; thread: string }

/** What stops an agent for his yes. `action` is stored with the question and runs as it is after the yes. */
export interface MailAsk { title: string; details: { label: string; value: string }[]; yes: string; mail: RequestMail; words?: string; action: { tool: string; arguments: Record<string, unknown> } }
export interface GmailOptions {
  given?: MailGiven[];
  /** Nothing may be written, drafts included. */
  readOnly?: boolean;
  /** Without it there is no sending. */
  ask?: (ask: MailAsk) => never;
  signal?: AbortSignal;
  /** How many drafts it has left, shared by every call of one piece of work. */
  drafts?: { count: number };
  /** Hears of each draft it left. */
  drafted?: (mail: MailCompose) => void;
}

/** The action a yes to an agent's email runs, through sendApproved. */
export const MAIL_SEND = "REMY_MAIL_SEND";
export const MAIL_DRAFT = "REMY_MAIL_DRAFT";

const allows = (grants: "all" | MailGrant[], key: string, access: "read" | "write") =>
  grants === "all" || grants.some((grant) => grant.app === "gmail" && (grant.key === undefined || grant.key === key) && (access === "read" || grant.access === "write"));

/** Sends exactly the email he said yes to, if this agent may still write from that mailbox. Asked again with the same one, it doesn't send again. Once it's in the outbox, stopping comes too late. */
export async function sendApproved(desk: MailDesk, grants: "all" | MailGrant[], given: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string; unsure?: boolean; unsent?: string }> {
  let mail: MailCompose;
  try {
    mail = composeOf({ seen: [], ...given });
    if (mail.bcc || mail.files || mail.forward || mail.draft) return { ok: false, text: "Failed: that isn't an email he was shown in full." };
    if (!allows(grants, mail.account, "write") || !(await desk.mailboxes()).some(({ key }) => key === mail.account)) return { ok: false, text: "Failed: sending from that mailbox isn't allowed any more." };
  } catch (error) {
    return { ok: false, text: `Failed: ${mailFailure(error)}` };
  }
  if (signal?.aborted) return { ok: false, text: "Not done: he stopped it before the email went." };
  let out;
  if (mail.thread) out = await desk.outbox.sendNow(mail);
  else {
    const { primary, from } = given;
    if (!mail.signed || typeof primary !== "string" || !primary || typeof from !== "string" || !from) {
      return { ok: false, text: `Failed: ${REVIEW_SENDER}`, unsent: REVIEW_SENDER };
    }
    out = await desk.senders.send(desk.outbox, mail, primary, from, signal);
  }
  if (out?.state === "sent") return { ok: true, text: `Sent to ${out.to.join(", ")}.` };
  if (out?.state !== "failed") return { ok: false, unsure: true, text: "Gmail didn't say whether it sent." };
  desk.outbox.clear(mail.key);
  return { ok: false, text: `Failed: ${out.error}`, ...(mail.thread || out.error === REVIEW_SENDER ? { unsent: out.error } : {}) };
}

/** What his card says of the conversation an email to `people` answers. A name stands beside its address, so one that looks like an address is left out. */
export function answersMail(account: string, thread: string, { subject, messages }: { subject: string; messages: MailMessage[] }, people: string[]): Pick<RequestMail, "about" | "names"> {
  const wanted = new Set(people.map((one) => one.toLowerCase()));
  const said = messages.flatMap(({ from, to, cc, reply_to = [] }) => [...to, ...cc, ...reply_to, from]).filter(({ name, email }) => name && !name.includes("@") && wanted.has(email.toLowerCase()));
  return { about: { kind: "mail", id: thread, label: subject, account }, ...(said.length ? { names: Object.fromEntries(said.map(({ name, email }) => [email.toLowerCase(), name])) } : {}) };
}

async function save(desk: MailDesk, mail: MailCompose, messages: MailMessage[], drafted?: GmailOptions["drafted"]) {
  try {
    await desk.saveForAgent(mail.account, mail, messages.flatMap((message) => message.draft !== undefined ? [message.text ?? htmlText(message.html ?? "")] : []));
  } catch (error) {
    if (error instanceof DraftNotStarted) return { ok: false, unsure: false, text: error.message };
    if (!(error instanceof MissingDraftReceipt) && !unknownOutcome(error)) throw error;
    return { ok: false, unsure: true, text: "Gmail didn't confirm saving the draft. It may have gone through. Don't repeat it. Check Drafts first." };
  }
  drafted?.(mail);
  return { ok: true, text: `Saved in Gmail's Drafts, to ${mail.to.join(", ")}. It hasn't been sent; only he can send it.` };
}

export async function saveApprovedDraft(desk: MailDesk, grants: "all" | MailGrant[], given: Record<string, unknown>, signal: AbortSignal, drafted?: GmailOptions["drafted"]) {
  const mail = composeOf(given, true);
  if (!mail.to.length || mail.bcc || mail.files || mail.forward || mail.draft || !allows(grants, mail.account, "write")) {
    return { ok: false, text: "That draft isn't allowed any more." };
  }
  let messages: MailMessage[];
  try {
    const box = (await desk.mailboxes()).find(({ key }) => key === mail.account);
    const sender = box && await mailSender(box.read, signal, true);
    if (!box || !sender?.primary || !sender.address || sender.primary !== given.primary || sender.address !== given.from) {
      return { ok: false, text: "That mailbox changed. Ask again before saving the draft." };
    }
    messages = mail.thread ? (await mailWords(box.read, mail.thread, signal)).messages : [];
    if (mail.thread && (!messages.length || JSON.stringify(messages.map(({ id }) => id)) !== JSON.stringify(mail.seen))) {
      return { ok: false, text: "That conversation changed. Read it again before saving a draft." };
    }
    signal.throwIfAborted();
  } catch (error) {
    return { ok: false, text: `The draft wasn't saved. I couldn't recheck the mailbox or conversation: ${mailFailure(error)}.` };
  }
  return save(desk, mail, messages, drafted);
}

const FOUND_MAX = 25;
const READ_CHARS = 24_000;
const DRAFTS_MAX = 10;
/** The longest email he's asked to say yes to, so he can see all of it. */
const ASK_CHARS = 20_000;

const words = (message: MailMessage) => mailWritten(message.text?.trim() ? message.text : message.html ? htmlText(message.html) : message.snippet);

function conversationReport(subject: string, messages: MailMessage[]): string {
  if (!messages.length) throw new Refusal("That conversation isn't there.");
  let left = READ_CHARS;
  const said = [];
  for (const message of [...messages].reverse()) {
    const whole = words(message);
    const text = whole.slice(0, left);
    left -= text.length;
    said.unshift({ from: message.from.you ? "him" : `${message.from.name} <${message.from.email}>`, to: message.to.map((one) => one.email), at: new Date(message.at).toISOString(), text, ...(text.length < whole.length || message.clipped ? { cut: true } : {}),
      ...(message.files.length ? { files: message.files.map((file) => file.name) } : {}), ...(message.draft !== undefined ? { unsent_draft: true } : {}) });
    if (left <= 0) break;
  }
  return untrusted("Gmail", JSON.stringify({ subject, messages: said })) + (said.length < messages.length ? "\nOlder messages were left out." : "") + (said.some((one) => one.cut) ? "\nA message marked cut goes on after what is shown here." : "");
}

/**
 * His Gmail for Remy, a bot or a coding run: search it, read a conversation, and, where he allowed writing, leave a
 * draft or ask him to send. Nothing here sends by itself, or changes or deletes his mail. A conversation he handed over
 * can be read without its mailbox being allowed, and nothing else in that mailbox can. Undefined with neither.
 */
export function gmailTool(desk: MailDesk, grants: "all" | MailGrant[], { given = [], readOnly = false, ask, signal, drafts = { count: 0 }, drafted }: GmailOptions = {}): Tool | undefined {
  const mine = grants === "all" ? grants : grants.filter((grant) => grant.app === "gmail");
  if (mine !== "all" && !mine.length && !given.length) return;
  const may = (key: string, access: "read" | "write") => !(readOnly && access === "write") && allows(mine, key, access);
  const searching = mine === "all" || mine.length > 0;
  const drafting = !readOnly && (mine === "all" || mine.some((grant) => grant.access === "write"));
  const sending = drafting && ask !== undefined;

  /** Names a mailbox in an id, the same way for as long as it stays connected. */
  const tag = (key: string) => key.slice(0, 8);
  /** The mailboxes it may read. */
  const mailboxes = async () => (await desk.mailboxes()).filter(({ key }) => may(key, "read"));
  /** "3f9a01bc:18c4a…": which mailbox, then which conversation. "given:1" is the first he handed over. */
  const conversation = async (id: unknown) => {
    const handed = given[Number(/^given:(\d{1,3})$/.exec(String(id ?? ""))?.[1]) - 1];
    if (handed) {
      const box = (await desk.mailboxes()).find(({ key }) => key === handed.account);
      if (!box) throw new Refusal("That mailbox isn't connected any more.");
      return { box, thread: handed.thread };
    }
    const [, from, thread] = /^([\w-]{8}):([\w-]+)$/.exec(String(id ?? "")) ?? [];
    const box = (await mailboxes()).find(({ key }) => tag(key) === from);
    if (!box || !gmailId(thread)) throw new Refusal("That isn't an id you were given.");
    return { box, thread };
  };

  const search = async ({ query, count }: { query?: string; count?: number }) => {
    const boxes = await mailboxes();
    if (!boxes.length) return "No Gmail is connected.";
    const max = Math.min(FOUND_MAX, Math.max(1, Math.floor(Number(count) || 10)));
    const pages = await Promise.all(boxes.map((box) => mailPage(box.read, box.key, query?.trim() ? { query: query.slice(0, 1000) } : { label: "INBOX" }, undefined, signal)
      .then((page) => ({ rows: page.rows.map((row) => ({ ...row, id: `${tag(box.key)}:${row.id}` })), more: Boolean(page.next) }), (error) => ({ rows: [], more: false, error: mailFailure(error) }))));
    const rows = pages.flatMap((page) => page.rows).sort((a, b) => b.at - a.at);
    const failed = pages.flatMap((page, i) => "error" in page ? [`Mailbox ${tag(boxes[i].key)} couldn't be read: ${page.error}.`] : []);
    return [untrusted("Gmail", JSON.stringify(rows.slice(0, max).map(({ id, subject, people, snippet, at, unread }) => ({
      id, subject, from: people.map((one) => one.you ? "him" : `${one.to ? "to " : ""}${one.name} <${one.email}>`), snippet, at: new Date(at).toISOString(), ...(unread ? { unread } : {}),
    })))), ...(rows.length > max || pages.some((page) => page.more) ? ["There is more than this; narrow the search rather than counting from it."] : []), ...failed].join("\n");
  };

  const read = async ({ id }: { id?: string }) => {
    const { box, thread } = await conversation(id);
    const { subject, messages } = await mailWords(box.read, thread, signal);
    return conversationReport(subject, messages);
  };

  interface Written { id?: string; to?: string; cc?: string; subject?: string; body?: string }
  /** What it wrote, as a message from the right mailbox to the right people. */
  const written = async ({ id, to, cc, subject, body }: Written, unfinished: boolean) => {
    const boxes = await mailboxes();
    const reply = id ? await conversation(id) : undefined;
    const box = reply?.box ?? boxes.find((one) => may(one.key, "write"));
    if (!box || !may(box.key, "write")) throw new Refusal("He hasn't allowed writing from that mailbox.");
    let people = unfinished ? draftRecipients(to, "To") : addresses(to ?? "").map((one) => one.email);
    const copies = unfinished ? draftRecipients(cc, "Cc") : addresses(cc ?? "").map((one) => one.email);
    if (to?.trim() && !people.length) throw new Refusal("Say who it's to, as an email address.");
    let about = subject ?? "";
    const its = reply && await mailWords(box.read, reply.thread, signal, unfinished);
    if (its) {
      const { messages } = its;
      if (!messages.length) throw new Refusal("That conversation isn't there.");
      about = its.subject;
      const last = messages.filter((message) => !message.from.you).pop();
      if (!people.length && unfinished && its.reply) people = [its.reply.to];
      if (!people.length && !unfinished && last) people = (last.reply_to ?? [last.from]).map((one) => one.email).filter(Boolean);
      if (!people.length && unfinished) throw new Refusal("I can't tell who that reply is for. Give an exact To address for him to confirm.");
    }
    if (!people.length) throw new Refusal("Say who it's to, as an email address.");
    if (!body?.trim()) throw new Refusal("Write the body.");
    const key = (unfinished && !reply ? AGENT_DRAFT : "") + crypto.randomUUID();
    const mail = composeOf({ key, account: box.key, to: people, cc: copies, subject: about, text: body, ...(reply ? { thread: reply.thread } : {}) }, unfinished);
    signal?.throwIfAborted();
    return { box, mail, its };
  };

  const full = () => new Refusal(`That's ${DRAFTS_MAX} drafts already. Stop and tell him.`);
  const question = async ({ box, mail, its }: Awaited<ReturnType<typeof written>>, draft: boolean): Promise<MailAsk> => {
    if (mail.text.length > ASK_CHARS) throw new Refusal(draft ? "That draft is too long for him to check." : "That's too long for him to check. Leave a draft instead.");
    const { address, primary, signature } = draft || mail.thread ? await mailSender(box.read, signal, draft) : await confirmedSender(box.read, signal);
    if (!address || (draft && !primary)) throw new Refusal("Gmail didn't say which address that mailbox is.");
    signal?.throwIfAborted();
    const text = !draft && signature ? `${mail.text.trimEnd()}\n\n${signature}` : mail.text;
    if (!draft && !mail.thread && text.length > ASK_CHARS) throw new Refusal("That's too long for him to check. Leave a draft instead.");
    const who = mail.to.length > 2 ? `${mail.to[0]} and ${mail.to.length - 1} others` : mail.to.join(" and ");
    const details = [...(primary && primary !== address ? [{ label: "Mailbox", value: primary }] : []), { label: "From", value: address }, { label: "To", value: mail.to.join(", ") }, ...(mail.cc ? [{ label: "Cc", value: mail.cc.join(", ") }] : []), { label: "Subject", value: mail.subject || "(none)" }, { label: "Message", value: text }];
    const about = mail.thread && its ? answersMail(box.key, mail.thread, its, [...mail.to, ...(mail.cc ?? [])]) : {};
    if (draft) return {
      title: `Save a draft to ${who}`, yes: "Save draft", details, mail: about,
      action: { tool: MAIL_DRAFT, arguments: { ...mail, primary, from: address, ...(its ? { seen: its.messages.map(({ id }) => id) } : {}) } },
    };
    return {
      title: `${mail.thread ? "Reply" : "Send an email"} to ${who}`, yes: "Send", details,
      mail: { edit: "Message", ...about }, words: "text",
      action: { tool: MAIL_SEND, arguments: { ...mail, ...(mail.thread && its ? { seen: its.seen } : { primary, from: address }), text, signed: true } },
    };
  };

  const draft = async (args: Written) => {
    if (drafts.count >= DRAFTS_MAX) throw full();
    const ready = await written(args, true);
    const { mail, its } = ready;
    if (drafts.count++ >= DRAFTS_MAX) throw full();
    if (its && given.length === 1 && given[0].account === mail.account && given[0].thread === mail.thread &&
        !mail.cc && its.reply?.bound && mail.to.length === 1 && mail.to[0] === its.reply.to) {
      const result = await save(desk, mail, its.messages, drafted);
      return result.ok ? result.text : (result.unsure ? "Unconfirmed: " : "Failed: ") + result.text;
    }
    if (!ask) throw new Refusal("He needs to confirm who the draft is for.");
    return question(ready, true);
  };

  return jsonTool({
    name: "gmail",
    description: [
      searching ? "His Gmail, in every mailbox he allowed." : "Email he handed you. Nothing else in his mail can be read.",
      searching ? "search: conversations matching query, in Gmail's search words (from:, to:, subject:, is:unread, newer_than:7d, has:attachment), or the inbox without one; count up to 25." : "",
      "read: one conversation by id, with who said what.",
      given.length ? `He handed you ${given.map((_, i) => `given:${i + 1}`).join(", ")}.` : "",
      drafting ? "draft: leaves an email in his Gmail Drafts (body, and to with subject, or id to answer that conversation; cc if needed). He sends it himself." : "",
      sending ? "send: asks him to send an email, given like a draft; he sees all of it and it goes only if he says yes. Use it when he wants the email sent, and draft when he'd rather finish it himself." : "",
    ].filter(Boolean).join(" "),
    parameters: object({
      action: { type: "string", enum: [...(searching ? ["search"] : []), "read", ...(drafting ? ["draft"] : []), ...(sending ? ["send"] : [])] },
      ...(searching ? { query: { type: "string" }, count: { type: "integer" } } : {}), id: { type: "string" },
      ...(drafting ? { to: { type: "string" }, cc: { type: "string" }, subject: { type: "string" }, body: { type: "string" } } : {}),
    }, ["action"]),
    strict: false,
    execute: async ({ action, ...args }: Written & { action: string; query?: string; count?: number }) => {
      let asked: MailAsk;
      try {
        if (action === "search" && searching) return await search(args);
        if (action === "read") return await read(args);
        if (action === "draft" && drafting) {
          const result = await draft(args);
          if (typeof result === "string") return result;
          asked = result;
        } else if (action === "send" && sending) asked = await question(await written(args, false), false);
        else return "Failed: there is no such action.";
      } catch (error) {
        if (signal?.aborted) throw error;
        return `Failed: ${mailFailure(error)}`;
      }
      return ask!(asked);
    },
  });
}
