import assert from "node:assert/strict";
import { test } from "node:test";
import { type MailKind, mailKind } from "../src/mail-kind.ts";
import { Feed, person } from "../src/feed.ts";
import { memorySql } from "./sqlite.ts";
import { LABELLED_MAIL, type LabelledMail } from "./fixtures/mail-kind.ts";

const NOISE = new Set<MailKind>(["promotion", "newsletter", "notification", "outreach"]);
const verdict = (mail: LabelledMail) => {
  const from = person(mail.from)!;
  return mailKind({ from: { name: from.name, handle: from.handle }, subject: mail.subject, text: mail.text, labels: mail.labels,
    headers: new Map(Object.entries(mail.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])), known: mail.known });
};

test("the labelled mailbox is big enough to mean something", () => {
  assert.ok(LABELLED_MAIL.length >= 60, `${LABELLED_MAIL.length} labelled emails`);
  assert.equal(new Set(LABELLED_MAIL.map(({ id }) => id)).size, LABELLED_MAIL.length);
  for (const kind of ["person", "travel", "event", "appointment", "bill", "renewal", "delivery", "invite", "account", "promotion", "newsletter", "notification", "outreach"] as MailKind[]) {
    assert.ok(LABELLED_MAIL.some((mail) => mail.kind === kind), kind);
  }
});

test("Needs you admits no marketing, newsletter, automated notice or cold outreach from the labelled mailbox", () => {
  const leaked = LABELLED_MAIL.filter((mail) => NOISE.has(mail.kind) && verdict(mail).home).map((mail) => `${mail.id}: ${verdict(mail).kind}`);
  assert.deepEqual(leaked, []);
});

test("every real person and commitment in the labelled mailbox reaches Needs you with its type", (t) => {
  const real = LABELLED_MAIL.filter((mail) => !NOISE.has(mail.kind));
  const wrong = real.filter((mail) => { const found = verdict(mail); return !found.home || found.kind !== mail.kind; })
    .map((mail) => `${mail.id}: want ${mail.kind}, got ${verdict(mail).kind}`);
  t.diagnostic(`${real.length - wrong.length}/${real.length} real items admitted with the right type`);
  assert.deepEqual(wrong, []);
});

test("every email gets the type it is labelled with", () => {
  const wrong = LABELLED_MAIL.filter((mail) => verdict(mail).kind !== mail.kind).map((mail) => `${mail.id}: want ${mail.kind}, got ${verdict(mail).kind}`);
  assert.deepEqual(wrong, []);
});

test("only mail a person wrote can get a reply draft", () => {
  const wrong = LABELLED_MAIL.filter((mail) => verdict(mail).person !== (mail.kind === "person" || mail.person === true))
    .map((mail) => `${mail.id}: want person ${mail.kind === "person" || mail.person === true}`);
  assert.deepEqual(wrong, []);
});

test("build and alert robots are notices, and people whose names only look like theirs stay people", () => {
  const kind = (name: string, handle: string) => mailKind({ from: { name, handle }, subject: "Site", text: "Can you look at this today?" }).kind;
  for (const [name, handle] of [["Build Bot", "builds@studio.test"], ["Studio CI", "ci@studio.test"], ["Site checks", "monitoring@studio.test"]]) assert.equal(kind(name, handle), "notification", handle);
  for (const [name, handle] of [["Tom Abbot", "tom.abbot@studio.test"], ["Jan Bot", "jan@studio.test"], ["Ci Wang", "ci.wang@studio.test"], ["Cindy Moss", "cindy@studio.test"], ["Bill Buildsworth", "buildsworth@studio.test"]]) assert.equal(kind(name, handle), "person", handle);
});

test("the labelled mailbox through Gmail: Needs you holds no noise, only people can be drafted for, and the intake keeps every real item with its type", async () => {
  const now = Date.UTC(2026, 11, 10, 18);
  const ordered = [...LABELLED_MAIL].sort((a, b) => Number(b.kind === "person") - Number(a.kind === "person"));
  const inbox = ordered.map((mail, i) => ({
    messageId: mail.id, threadId: `thread-${mail.id}`, sender: mail.from, subject: mail.subject, messageText: mail.text,
    labelIds: ["INBOX", "UNREAD", ...(mail.labels ?? [])], messageTimestamp: new Date(now - (i + 1) * 60_000).toISOString(),
    payload: { headers: [["From", mail.from], ...Object.entries(mail.headers ?? {})].map(([name, value]) => ({ name, value })) },
  }));
  const sent = [...new Set(LABELLED_MAIL.filter((mail) => mail.known).map((mail) => mail.from))].map((to, i) => ({
    messageId: `sent-${i}`, threadId: `sent-thread-${i}`, to, labelIds: ["SENT"], messageTimestamp: new Date(now - 5 * 86_400_000).toISOString(),
  }));
  const byId = new Map(inbox.map((message) => [message.messageId, message]));
  const run = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return { payload: byId.get(String(args.message_id))?.payload };
    assert.equal(tool, "GMAIL_FETCH_EMAILS");
    const query = String(args.query);
    if (query.includes("category:promotions") && query.includes("from:")) return { messages: inbox.filter((message) => message.labelIds.includes("CATEGORY_PROMOTIONS")) };
    if (query.startsWith("newer_than:14d") || query.endsWith(" in:sent")) return { messages: sent };
    return { messages: [...inbox, ...sent] };
  };
  const gmail = [{ key: "b".repeat(64), account: "fixture-gmail", multi: false, run }];
  const feed = new Feed(memorySql(), () => {}, () => now);
  const { items } = await feed.get(["gmail"], run, undefined, "UTC", true, undefined, gmail);
  const label = new Map(LABELLED_MAIL.map((mail) => [mail.id, mail]));
  const shown = items.filter((item) => item.kind === "reply").map((item) => ({ item, mail: label.get(item.id.split(":").at(-1)!)! }));
  assert.deepEqual(shown.filter(({ mail }) => NOISE.has(mail.kind)).map(({ mail }) => mail.id), []);
  assert.deepEqual(shown.filter(({ item, mail }) => item.reply_expected !== false && mail.kind !== "person" && !mail.person).map(({ mail }) => mail.id), []);
  for (const mail of LABELLED_MAIL.filter((one) => one.kind === "person")) assert.ok(shown.some(({ mail: found }) => found === mail), mail.id);

  assert.equal(await feed.scanMail(gmail), false);
  const intake = feed.newMail(gmail).map((one) => ({ one, mail: label.get(one.id.split(":").at(-1)!)! }));
  assert.deepEqual(intake.filter(({ mail }) => NOISE.has(mail.kind)).map(({ mail }) => mail.id), []);
  assert.deepEqual(LABELLED_MAIL.filter((mail) => !NOISE.has(mail.kind))
    .filter((mail) => intake.find((entry) => entry.mail === mail)?.one.kind !== mail.kind).map((mail) => mail.id), []);
  assert.deepEqual(intake.filter(({ one, mail }) => one.canReply && mail.kind !== "person" && !mail.person).map(({ mail }) => mail.id), []);
});
