import assert from "node:assert/strict";
import { test } from "node:test";
import { MailTaught } from "../src/mail-taught.ts";
import type { RecentMail } from "../src/recent-mail.ts";
import { memorySql } from "./sqlite.ts";

const row = (n: number, from = "crew@brew.test", more: Partial<RecentMail> = {}): RecentMail =>
  ({ id: "gmail:k:" + n, app: "gmail", kind: "reply", from: { name: "Brew", id: from }, title: "Issue " + n, snippet: "Markets rose.", at: n, mail_kind: "person", matters: true, reply_expected: null, unread: true, ...more });
const laid = (taught: MailTaught, ...rows: RecentMail[]) => { taught.apply(rows); return rows.map(({ matters, needed }) => [matters, needed !== undefined]); };

test("one answer settles its email, two alike settle the sender, and an email that asks him something still shows", () => {
  const taught = new MailTaught(memorySql());
  assert.equal(taught.teach(row(1), false), undefined);
  assert.deepEqual(laid(taught, row(1), row(2)), [[false, false], [true, false]]);
  assert.deepEqual(taught.teach(row(2), false), { box: "gmail:k", app: "gmail", id: "crew@brew.test", name: "Brew", needs: false });
  assert.equal(taught.teach(row(3), false), undefined, "said once, not each time");
  assert.deepEqual(laid(taught, row(4), row(5, undefined, { title: "Can you talk today?" }), row(6, undefined, { reply_expected: true }), row(7, "lee@studio.test"), row(8, undefined, { asks: true })),
    [[false, false], [true, false], [true, false], [true, false], [true, false]]);
});

test("a sender he wants to see brings their new mail up, but not what he has read or answered", () => {
  const taught = new MailTaught(memorySql());
  taught.teach(row(1), true);
  taught.teach(row(2), true);
  const quiet = { matters: false, reply_expected: false } as const;
  assert.deepEqual(laid(taught, row(3, undefined, quiet), row(4, undefined, { ...quiet, unread: undefined }), row(5, undefined, { ...quiet, answered: true }), row(1, undefined, quiet)),
    [[true, true], [false, false], [true, false], [true, true]]);
});

test("changing his mind counts at once, and an answer can be taken back or forgotten", () => {
  const taught = new MailTaught(memorySql());
  for (const n of [1, 2]) taught.teach(row(n), false);
  taught.teach(row(3), true);
  assert.deepEqual(taught.senders(), [], "his last two answers no longer agree");
  taught.undo("gmail:k:3");
  assert.deepEqual(taught.senders().map(({ needs }) => needs), [false]);
  taught.forget("gmail", "crew@brew.test");
  assert.deepEqual([taught.senders(), taught.says("gmail:k:1")], [[], undefined]);
});

test("an answer about mail with no sender settles only that email, and a disconnected account takes its answers with it", () => {
  const taught = new MailTaught(memorySql());
  for (const n of [1, 2]) taught.teach({ ...row(n), from: undefined }, false);
  assert.deepEqual(taught.senders(), []);
  taught.teach(row(3), true);
  taught.removeConnection("gmail:k:");
  assert.equal(taught.says("gmail:k:3"), undefined);
});

test("taking an answer back restores the one before it, its place among the sender's answers, and until when he had put the email away", () => {
  const taught = new MailTaught(memorySql());
  taught.teach(row(1), true);
  taught.teach(row(2), true);
  assert.equal(taught.teach(row(1), false), undefined);
  assert.deepEqual([taught.says("gmail:k:1"), taught.senders()], [false, []]);
  taught.undo("gmail:k:1");
  assert.deepEqual([taught.says("gmail:k:1"), taught.senders().map(({ needs }) => needs)], [true, [true]]);
  taught.teach(row(3), true, 900);
  assert.equal(taught.undo("gmail:k:3"), 900);
  assert.equal(taught.says("gmail:k:3"), undefined);
});

test("what he taught in one account says nothing about the same sender in another", () => {
  const taught = new MailTaught(memorySql());
  for (const n of [1, 2]) taught.teach(row(n), false);
  const other = (n: number) => ({ ...row(n), id: "gmail:other:" + n });
  assert.deepEqual(laid(taught, row(3), other(3)), [[false, false], [true, false]]);
  taught.teach(other(1), false);
  taught.teach(other(2), false);
  taught.forget("gmail:k", "crew@brew.test");
  assert.deepEqual(taught.senders().map(({ box }) => box), ["gmail:other"]);
  taught.forget("gmail", "crew@brew.test");
  assert.deepEqual(taught.senders(), []);
});
