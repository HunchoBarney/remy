import { tool, type Tool } from "@openai/agents";
import { object } from "../agent.ts";
import { Refusal } from "../calendar.ts";
import type { MailMessage } from "../mail-contract.ts";
import { type MailDesk, mailFailure } from "../mail-desk.ts";
import { addresses, gmailId, htmlText, mailPage, mailWords } from "../mail-read.ts";
import { composeOf, saveDraft } from "../mail-send.ts";
import { mailWritten } from "../mail-source.ts";
import { untrusted } from "../untrusted.ts";

/** What he let this agent do with one app's account; with no `key`, with every account of that app. */
export interface MailGrant { app: string; key?: string; access: "read" | "write" }

/** One conversation he handed to an agent, such as the mail link on the issue it works on. */
export interface MailGiven { account: string; thread: string }

const FOUND_MAX = 25;
const READ_CHARS = 24_000;
const DRAFTS_MAX = 10;

const words = (message: MailMessage) => mailWritten(message.text?.trim() ? message.text : message.html ? htmlText(message.html) : message.snippet);

/**
 * His Gmail for Remy, a bot or a coding run: search it, read a conversation, and leave a draft in Gmail's Drafts where he
 * allowed that. There is no way to send, change or delete anything here. A conversation he handed over can be read
 * without its mailbox being allowed, and nothing else in that mailbox can. Undefined with neither.
 */
export function gmailTool(desk: MailDesk, grants: "all" | MailGrant[], given: MailGiven[] = [], signal?: AbortSignal): Tool | undefined {
  const mine = grants === "all" ? grants : grants.filter((grant) => grant.app === "gmail");
  if (mine !== "all" && !mine.length && !given.length) return;
  const may = (key: string, access: "read" | "write") => mine === "all" || mine.some((grant) => (grant.key === undefined || grant.key === key) && (access === "read" || grant.access === "write"));
  const searching = mine === "all" || mine.length > 0;
  const drafting = mine === "all" || mine.some((grant) => grant.access === "write");
  let drafted = 0;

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
  };

  const full = () => new Refusal(`That's ${DRAFTS_MAX} drafts already. Stop and tell him.`);
  const draft = async ({ id, to, subject, body }: { id?: string; to?: string; subject?: string; body?: string }) => {
    if (drafted >= DRAFTS_MAX) throw full();
    const boxes = await mailboxes();
    const reply = id ? await conversation(id) : undefined;
    const box = reply?.box ?? boxes.find((one) => may(one.key, "write"));
    if (!box || !may(box.key, "write")) throw new Refusal("He hasn't allowed drafts in that mailbox.");
    let people = addresses(to ?? "").map((one) => one.email);
    if (!people.length && reply) {
      const last = (await mailWords(box.read, reply.thread, signal)).messages.filter((message) => !message.from.you).pop();
      people = (last?.reply_to ?? (last ? [last.from] : [])).map((one) => one.email).filter(Boolean);
    }
    if (!people.length) throw new Refusal("Say who it's to, as an email address.");
    if (!body?.trim()) throw new Refusal("Write the body.");
    signal?.throwIfAborted();
    if (drafted++ >= DRAFTS_MAX) throw full();
    const mail = composeOf({ key: crypto.randomUUID(), account: box.key, to: people, subject: subject ?? "", text: body, ...(reply ? { thread: reply.thread } : {}) }, true);
    await saveDraft(box.write, mail);
    return `Saved in Gmail's Drafts, to ${mail.to.join(", ")}. It hasn't been sent; only he can send it.`;
  };

  return tool({
    name: "gmail",
    description: [
      searching ? "His Gmail, in every mailbox he allowed." : "Email he handed you. Nothing else in his mail can be read.",
      searching ? "search: conversations matching query, in Gmail's search words (from:, to:, subject:, is:unread, newer_than:7d, has:attachment), or the inbox without one; count up to 25." : "",
      "read: one conversation by id, with who said what.",
      given.length ? `He handed you ${given.map((_, i) => `given:${i + 1}`).join(", ")}.` : "",
      drafting ? "draft: leaves an email in his Gmail Drafts (body, and to with subject, or id to answer that conversation). It can't be sent from here: he sends it himself." : "",
    ].filter(Boolean).join(" "),
    parameters: object({
      action: { type: "string", enum: [...(searching ? ["search"] : []), "read", ...(drafting ? ["draft"] : [])] },
      ...(searching ? { query: { type: "string" }, count: { type: "integer" } } : {}), id: { type: "string" },
      ...(drafting ? { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } } : {}),
    }, ["action"]),
    strict: false,
    execute: async ({ action, ...args }: any) => {
      try {
        if (action === "search" && searching) return await search(args);
        if (action === "read") return await read(args);
        if (action === "draft" && drafting) return await draft(args);
        return "Failed: there is no such action.";
      } catch (error) {
        if (signal?.aborted) throw error;
        return `Failed: ${mailFailure(error)}`;
      }
    },
  });
}
