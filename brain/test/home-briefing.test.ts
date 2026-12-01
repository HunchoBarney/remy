import assert from "node:assert/strict";
import { test } from "node:test";
import { homeBriefing, homeBriefingRequest } from "../src/home-briefing.ts";
import { MailActions } from "../src/mail-actions.ts";
import { Suggestions } from "../src/suggest.ts";
import { memorySql } from "./sqlite.ts";

const NOW = Date.parse("2026-12-01T18:00:00Z");
const mail = (id: string, subject: string, text: string, canReply = false) => ({
  id: "gmail:" + id, thread: id, from: { name: "Airline", handle: "private@example.test" }, subject, text, canReply, at: NOW,
});
const flight = mail("flight", "Private subject", "Airline confirmed your outbound flight on Dec 20, 2026: 6:30 pm UTC.");
const payment = mail("invoice", "Private account balance", "Payment is due Dec 20, 2026.");
const reply = mail("reply", "Private request", "Please reply.", true);
const ambiguous = mail("travel", "Flight confirmation", "They wrote “Your flight is confirmed.” Outbound: Dec 20, 2026: 6:30 pm UTC.");

test("an explicit briefing uses the same Home order and never places item text in the generic reply", () => {
  const sql = memorySql();
  const actions = new MailActions(sql);
  const home = new Suggestions(sql);
  const found = actions.candidates([payment, flight, reply], NOW, {}, { timeZone: "UTC", localOnly: true });
  home.found(found, NOW, []);
  const ranked = home.open(NOW, () => false);
  const spoken = homeBriefing(ranked, true, true);
  assert.deepEqual(spoken.ids, ranked.map(({ id }) => id));
  assert.ok(spoken.ids[0].endsWith(":reply"));
  assert.deepEqual(spoken.speak, { mode: "count", text: spoken.text });
  home.act(ranked[0].id, "dismiss");
  const next = home.open(NOW, () => false);
  const detailed = homeBriefing(next, true, true);
  assert.deepEqual(detailed.speak, { mode: "item", top: next[0].id, text: "Confirmed flight on Dec 20." });
  assert.doesNotMatch(detailed.text, /Dec 20|flight|private/i);
  assert.doesNotMatch(JSON.stringify(detailed), /private subject|private@example/i);
});

test("bills, ambiguous travel, incomplete reads and legacy clients get count-only speech", () => {
  const actions = new MailActions(memorySql());
  for (const [item, complete, localSpeech] of [
    [payment, true, true], [ambiguous, true, true], [flight, false, true], [flight, true, false],
  ] as const) {
    const found = actions.candidates([item], NOW, {}, { timeZone: "UTC", localOnly: true }).map(({ suggestion }) => suggestion);
    const brief = homeBriefing(found, complete, localSpeech);
    assert.deepEqual(brief.speak, { mode: "count", text: brief.text });
    assert.doesNotMatch(JSON.stringify(brief.speak), /Dec 20|invoice|flight|private/i);
    if (!localSpeech) assert.equal(brief.text, "I found a few things for you in Home.");
  }
  assert.equal(homeBriefing([], true, true).speak, undefined);
  assert.equal(homeBriefingRequest("Hey, Remy, what should I know?"), true);
  assert.equal(homeBriefingRequest("Tell me what should I know about this mail?"), false);
  assert.equal(homeBriefingRequest("What should I know? Send a reply."), false);
});
