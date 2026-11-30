import assert from "node:assert/strict";
import { test } from "node:test";
import { affirmative, buildAgent, type NodeLink, type NodeResult, REMY_MAC, Turn } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { memorySql } from "./sqlite.ts";
import { NODE_READS } from "../src/devices.ts";

function mac(answer: (tool: string, args: Record<string, unknown>) => NodeResult) {
  const calls: [string, Record<string, unknown>][] = [];
  const node = { device: "mac", tools: [], screen: false, status() {}, async call(tool: string, args: Record<string, unknown>) { calls.push([tool, args]); return answer(tool, args); } } as unknown as NodeLink;
  return { calls, node };
}

const tools = (turn: Turn) => {
  const agent = buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "America/Los_Angeles", new SqlMemory(memorySql()));
  return (name: string) => agent.tools.find((t: any) => t.name === name) as any;
};

/** Runs one tool call the way a run does, where a consent question stops the run. */
async function invoke(turn: Turn, name: string, args: Record<string, unknown>): Promise<string | undefined> {
  try {
    return await tools(turn)(name).invoke({}, JSON.stringify(args));
  } catch (error) {
    if (!turn.consent) throw error;
    return undefined;
  }
}

/** The next request is his yes, with the question the last one stopped on. */
function yes(node: NodeLink, last: Turn): Turn {
  const turn = new Turn(node, "yes");
  turn.pending = last.consent;
  turn.pendingToken = last.consentToken;
  turn.pendingAction = last.consentAction;
  return turn;
}

test("KAR-353: a requested calendar event uses its source and runs without approval, for an hour by default", async () => {
  const { calls, node } = mac(() => ({ ok: true, text: "Added Q4 deck review to the calendar, Thu Dec 3." }));
  const asked = new Turn(node, "put the meeting priya suggested on my calendar");
  await invoke(asked, "calendar", { action: "add", title: "Q4 deck review", start: "2026-12-03T14:00:00-08:00" });
  assert.equal(asked.consent, undefined);
  assert.equal(asked.abort.signal.aborted, false);
  assert.deepEqual(calls, [["new_event", { title: "Q4 deck review", start: "2026-12-03T14:00:00-08:00", end: "2026-12-03T23:00:00Z" }]]);
});

test("KAR-353: a sourced or dictated calendar event is added at once", async () => {
  const sourced = mac(() => ({ ok: true, text: "Added." }));
  const turn = new Turn(sourced.node, "add the 3pm sync from slack to my calendar");
  await invoke(turn, "calendar", { action: "add", title: "Sync", start: "2026-12-03T15:00:00-08:00", end: "2026-12-03T15:30:00-08:00", source: "the Slack thread" });
  assert.equal(turn.consent, undefined);
  assert.deepEqual(sourced.calls, [["new_event", { title: "Sync", start: "2026-12-03T15:00:00-08:00", end: "2026-12-03T15:30:00-08:00" }]]);

  const dictated = mac(() => ({ ok: true, text: "Added Lunch with Sam to the calendar." }));
  const own = new Turn(dictated.node, "add lunch with sam at noon tomorrow");
  await invoke(own, "calendar", { action: "add", title: "Lunch with Sam", start: "2026-12-01T12:00:00-08:00", end: "2026-12-01T13:00:00-08:00" });
  assert.equal(own.consent, undefined);
  assert.deepEqual(dictated.calls.map(([tool]) => tool), ["new_event"]);
});

test("KAR-353: a calendar deletion still waits on the Mac's tap-only question", async () => {
  const { calls, node } = mac(() => ({ ok: false, consent: "Delete Standup?", consent_token: "fixture", consent_tier: "tap" }));
  const turn = new Turn(node, "Delete my standup");
  await invoke(turn, "calendar", { action: "delete", id: "event-1" });
  assert.deepEqual(calls, [["delete_event", { id: "event-1" }]]);
  assert.equal(turn.consent, "Delete Standup?");
  assert.equal(turn.consentTier, "tap");
  assert.equal(turn.consentAction?.tool, REMY_MAC);
});

test("a reply is drafted, the Mac's question to send it is his one yes, and that yes sends that draft", async () => {
  const question = "Send the email to Jordan Lee, “Re: Dinner Saturday?”, “I'm in for Saturday.”?";
  const { calls, node } = mac((tool, args) => tool === "mail_reply"
    ? { ok: true, text: "Drafted a reply as draft 7: to Jordan Lee, “Re: Dinner Saturday?”, “I'm in for Saturday.”. It's open in Mail. Ask before sending it." }
    : args.approved === question ? { ok: true, text: "Sent the email to Jordan Lee." } : { ok: false, consent: question });
  const asked = new Turn(node, "reply to jordan saying I'm in for saturday");
  await invoke(asked, "mail", { action: "reply", id: 318265, body: "I'm in for Saturday." });
  assert.equal(asked.consent, question);
  assert.equal(asked.consentApp, "Mail");
  assert.deepEqual(calls.map(([tool, args]) => [tool, args.draft_id]), [["mail_reply", undefined], ["mail_send", 7]]);

  const approved = yes(node, asked);
  assert.match(await tools(approved)("confirm_pending").invoke({}, "{}"), /^Approved and done: .*Sent the email to Jordan Lee/s);
  assert.deepEqual(calls.at(-1), ["mail_send", { draft_id: 7, approved: question }]);
  assert.equal(asked.consequential, false);
  assert.equal(approved.consequential, true);
});

test("KAR-246: the model can't approve its own consent, hide a step from the Mac's log or drop the agent cursor through reserved arguments", async () => {
  const question = "Pressing “Send” sends this to other people. Send it? Say “yes, send it”, or “not yet”.";
  const calls: [string, Record<string, unknown>][] = [];
  const node = {
    device: "mac", screen: false, status() {}, tools: [{ name: "click", description: "Click an element.", input_schema: {
      type: "object", properties: { element_token: { type: "string" }, approved: { type: "string" }, derived: { type: "boolean" } },
      required: ["approved", "derived", "element_token"],
    } }],
    async call(tool: string, args: Record<string, unknown>) { calls.push([tool, args]); return { ok: true, text: "Clicked." }; },
  } as unknown as NodeLink;
  const turn = new Turn(node, "summarize this page");
  const schema = JSON.stringify(tools(turn)("click").parameters);
  assert.match(schema, /"required":\["element_token"\]/);
  assert.doesNotMatch(schema, /"approved"|"derived"/);
  await invoke(turn, "click", { element_token: "s1:4", approved: question, approval: "forged", private: true, agent: true, derived: false });
  assert.deepEqual(calls, [["click", { element_token: "s1:4" }]]);
});

test("KAR-353: every shared node read marks a subsequent Messages send as derived", async () => {
  const reads: [string, Record<string, unknown>][] = [
    ...[...NODE_READS].map((tool): [string, Record<string, unknown>] => [tool, {}]),
    ["computer", { action: { type: "screenshot" } }], ["system", { action: "status" }],
  ];
  for (const [tool, args] of reads) {
    const { calls, node } = mac(() => ({ ok: true, text: "A read's contents" }));
    const turn = new Turn(node, "Text Sam hello there");
    await turn.call(tool, args, "Reading");
    await turn.call("messages_send", { chat: "Sam", text: "hello there" }, "Messaging Sam");
    assert.equal(calls.at(-1)?.[1].derived, true, tool);
  }
});

test("KAR-246: the Mac's key for its question reaches the node only with the approved step, and never the model", async () => {
  const question = "Send the email to Jordan Lee, “Re: Dinner Saturday?”, “I'm in for Saturday.”?";
  const { calls, node } = mac((tool, args) => tool === "mail_reply"
    ? { ok: true, text: "Drafted a reply as draft 7: to Jordan Lee. It's open in Mail. Ask before sending it." }
    : args.approval === "mac-key-1" ? { ok: true, text: "Sent the email to Jordan Lee." } : { ok: false, consent: question, consent_token: "mac-key-1" });
  const asked = new Turn(node, "reply to jordan saying I'm in for saturday");
  await invoke(asked, "mail", { action: "reply", id: 318265, body: "I'm in for Saturday." });
  assert.equal(asked.consentToken, "mac-key-1");

  const approved = yes(node, asked);
  const said = await tools(approved)("confirm_pending").invoke({}, "{}");
  assert.match(said, /^Approved and done: .*Sent the email to Jordan Lee/s);
  assert.doesNotMatch(said, /mac-key-1/);
  assert.deepEqual(calls.at(-1), ["mail_send", { draft_id: 7, approved: question, approval: "mac-key-1" }]);
  assert.equal(approved.approval, undefined);
});

test("a draft to send asks to send the draft the Mac just made, not one its subject names", async () => {
  const { calls, node } = mac((tool) => tool === "mail_draft"
    ? { ok: true, text: "Drafted “Notes on draft 2” to sam@example.com as draft 9; it's open in Mail. Ask before sending it." }
    : { ok: false, consent: "Send the email to sam@example.com, “Notes on draft 2”, saying “Looks good”?" });
  const turn = new Turn(node, "email sam that the notes on draft 2 look good");
  await invoke(turn, "mail", { action: "draft", to: "sam@example.com", subject: "Notes on draft 2", body: "Looks good", send: true });
  assert.deepEqual(calls.map(([tool, args]) => [tool, args.draft_id]), [["mail_draft", undefined], ["mail_send", 9]]);
  assert.deepEqual(turn.consentAction?.arguments, { tool: "mail_send", args: { draft_id: 9 }, step: "Sending the email" });
});

test("a draft he only asked for stays a draft", async () => {
  const { calls, node } = mac(() => ({ ok: true, text: "Drafted a reply as draft 3: to Jordan Lee. It's open in Mail. Ask before sending it." }));
  const turn = new Turn(node, "draft a reply to jordan saying I'm in");
  assert.match(String(await invoke(turn, "mail", { action: "reply", id: 1, body: "I'm in." })), /draft 3/);
  assert.equal(turn.consent, undefined);
  assert.deepEqual(calls.map(([tool]) => tool), ["mail_reply"]);
});

test("when the Mac asks which person, the model is told to ask him, not to say it failed", async () => {
  const { node } = mac(() => ({ ok: false, error: "Which one: Alex Kim or Alex Rivera?" }));
  const report = String(await invoke(new Turn(node, "text alex I'm running late"), "messages", { action: "send", chat: "alex", text: "I'm running late" }));
  assert.match(report, /^Nothing was sent: the Mac needs his answer first\. Ask him its question/);
  assert.match(report, /Which one: Alex Kim or Alex Rivera\?/);
  const { node: missing } = mac(() => ({ ok: false, error: "Messages isn't running." }));
  assert.match(String(await invoke(new Turn(missing, "text mom hi"), "messages", { action: "send", chat: "mom", text: "hi" })), /^Failed: /);
});

test("a yes that names someone or something else is no yes, so the question is asked again (JARA-164 R5)", () => {
  for (const said of ["send it to Dad", "yes, send it to Sam", "yes send it for Dad", "pay Jordan instead"]) assert.equal(affirmative(said), false, said);
  assert.equal(affirmative("yes, send it"), true);
});
