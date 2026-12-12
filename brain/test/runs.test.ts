import assert from "node:assert/strict";
import { test } from "node:test";
import { control, DEFAULT_LIMITS, freeSlot, isHandoff, midStep, pendingReply, runLabel, runLimit, SLOTS, stopAction, stopRecipient } from "../src/runs.ts";

const runs = [
  { id: "desk", request: "look for a standing desk on Amazon", label: "Standing desk", started: 1 },
  { id: "table", request: "book a table at Nopa for 8 tonight", label: "Table", started: 2 },
  { id: "inbox", request: "have an agent clean up my inbox", label: "Inbox", started: 3 },
];

test("each tier's limit comes from RUN_LIMITS over the defaults, between 1 and the palette", () => {
  assert.deepEqual(DEFAULT_LIMITS, { trial: 4, standard: 4, pro: 6, max: 8, owner: 8 });
  assert.equal(runLimit("standard"), 4);
  assert.equal(runLimit("pro", '{"pro":5}'), 5);
  assert.equal(runLimit("max", '{"pro":5}'), 8);
  assert.equal(runLimit("owner", '{"owner":20}'), SLOTS);
  assert.equal(runLimit("standard", '{"standard":0}'), 1);
  assert.equal(runLimit("standard", "not json"), 4);
});

test("a new run takes the lowest colour slot nobody holds, and none past the limit", () => {
  assert.equal(freeSlot([], 4), 0);
  assert.equal(freeSlot([0, 2], 4), 1);
  assert.equal(freeSlot([1, 0, 2], 4), 3);
  assert.equal(freeSlot([0, 1, 2, 3], 4), undefined);
  assert.equal(freeSlot([0, 1, 2, 3], 6), 4);
});

test("explicit agent work is a handoff; an inquiry about background activity is not", () => {
  assert.equal(isHandoff("Run an agent to research hotels."), true);
  assert.equal(isHandoff("Could you check whether agents run in the background?"), false);
  assert.equal(isHandoff("Check whether the store is open in the background."), true);
});

test("a run is labelled by what it's about", () => {
  assert.equal(runLabel("book a table at Nopa for 8 tonight"), "Table");
  assert.equal(runLabel("Hey Remy, look for a standing desk on Amazon"), "Standing desk");
  assert.equal(runLabel("have an agent clean up my inbox"), "Inbox");
  assert.equal(runLabel("find me flights to Tokyo"), "Flights");
  assert.equal(runLabel("research electric bikes under 2000 dollars"), "Electric bikes");
  assert.equal(runLabel("do it"), "Do");
});

test("a run is named for its task, not the app or window it works in, and a message for whom it's to", () => {
  const apps = ["TextEdit", "Google Chrome", "Messages", "Music", "Finder"];
  assert.equal(runLabel("reply to the email from Dana", apps), "Reply to Dana");
  assert.equal(runLabel("text mom that I'm running late", apps), "Text Mom");
  assert.equal(runLabel("write an email to Dana about lunch", apps), "Email Dana");
  assert.equal(runLabel("draft a reply to Sam's invite", apps), "Reply to Sam");
  assert.equal(runLabel("send back the signed form to Dana", apps), "Signed form");
  assert.equal(runLabel("draft a reply to the latest email from Sam", apps), "Reply to Sam");
  assert.equal(runLabel("reply to the latest email", apps), "Latest email");
  assert.equal(runLabel("order my groceries", apps), "Groceries");
  assert.equal(runLabel("In TextEdit, in the window titled live-a, write a grocery list", apps), "Grocery list");
  assert.equal(runLabel('In TextEdit, in the window titled "Untitled 2", write a grocery list', apps), "Grocery list");
  assert.equal(runLabel("in the window titled untitled 2 write a grocery list", apps), "Grocery list");
  assert.equal(runLabel("search Google Chrome for flights to Tokyo", apps), "Flights");
  assert.equal(runLabel("play some music", apps), "Music");
  assert.equal(runLabel("text José that I'm late", apps), "Text José");
  assert.equal(runLabel("reply to Zoë", apps), "Reply to Zoë");
  assert.ok(runLabel("research the best noise-cancelling headphones for long-haul flights", apps).length <= 24);
});

test("voice stops one run by what it's about, the newest by default, or all of them", () => {
  assert.deepEqual(control("stop the desk one", runs), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("Cancel the booking.", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("stop", runs), { kind: "stop", runs: ["inbox"] });
  assert.deepEqual(control("okay stop that", runs), { kind: "stop", runs: ["inbox"] });
  assert.deepEqual(control("stop everything", runs), { kind: "stop", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("never mind", runs), { kind: "stop", runs: ["inbox"] });
});

test("a stop names the run that shares the most words with it, not every run sharing one", () => {
  const lists = [
    { id: "grocery", request: "open TextEdit and write a grocery list: eggs, milk, bread and coffee", label: "Grocery list", started: 1 },
    { id: "packing", request: "also make a packing list for Disney World in Notes", label: "Packing list", started: 2 },
  ];
  assert.deepEqual(control("stop the packing list", lists), { kind: "stop", runs: ["packing"] });
  assert.deepEqual(control("stop the grocery list", lists), { kind: "stop", runs: ["grocery"] });
  assert.deepEqual(control("stop the lists", lists), { kind: "stop", runs: ["packing", "grocery"] });
  assert.deepEqual(control("how's the packing list going?", lists), { kind: "status", runs: ["packing"] });
});

test("a stop that names two runs stops both, even when one shares more words with it", () => {
  const going = [
    { id: "grocery", request: "open TextEdit and write a grocery list: eggs, milk, bread and coffee", label: "Grocery list", started: 1 },
    { id: "calendar", request: "find a free slot on my calendar next week", label: "Calendar", started: 2 },
    { id: "packing", request: "also make a packing list for Disney World in Notes", label: "Packing list", started: 3 },
  ];
  assert.deepEqual(control("stop the grocery list and the calendar", going), { kind: "stop", runs: ["calendar", "grocery"] });
  assert.deepEqual(control("cancel the grocery list, the calendar", going), { kind: "stop", runs: ["calendar", "grocery"] });
  assert.deepEqual(control("stop the grocery and packing lists", going), { kind: "stop", runs: ["packing", "grocery"] });
  assert.deepEqual(control("stop the packing list", going), { kind: "stop", runs: ["packing"] });
  assert.deepEqual(control("how are the grocery list and the calendar going?", going), { kind: "status", runs: ["calendar", "grocery"] });
});

test("a stop matches only affirmative names, even when an excluded name shares more words", () => {
  assert.deepEqual(control("stop the table not the standing desk", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("stop the table, not the desk, please", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("Cancel the desk and the inbox, but NOT the table.", runs, true), { kind: "stop", runs: ["inbox", "desk"] });
  assert.deepEqual(control("stop the table, don’t stop the desk", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("stop the music, not the desk", runs), { kind: "clarify" });
  assert.deepEqual(control("stop not the inbox", runs), { kind: "clarify" });
  assert.deepEqual(control("stop the table, not", runs), { kind: "clarify" });
  assert.equal(control("don't stop the desk one", runs), undefined);
});

test("an exclusion breaks a naming tie without promoting a weaker match", () => {
  const lamp = { id: "lamp", request: "find a desk lamp", label: "Desk lamp", started: 4 };
  assert.deepEqual(control("stop the desk ones, not the lamp", [...runs, lamp]), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("stop the desk ones except the lamp", [...runs, lamp]), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("stop the desk lamp, not the lamp", [...runs, lamp]), { kind: "clarify" });
  assert.deepEqual(control("stop the desk lamp, not the desk", [...runs, lamp]), { kind: "clarify" });
});

test("a negative verb in a reminder's name is not a second Stop instruction", () => {
  for (const name of ["reminder don't forget the groceries", "reminder do not forget the groceries"]) {
    const reminders = [
      { id: "groceries", request: `set a ${name}`, label: "Reminder", started: 1 },
      { id: "milk", request: "set a reminder to buy milk", label: "Reminder", started: 2 },
    ];
    assert.deepEqual(control(`stop the ${name}`, reminders), { kind: "stop", runs: ["groceries"] });
  }
});

test("a stop about something no run is doing is a new request", () => {
  assert.equal(control("stop the music", runs), undefined);
  assert.equal(control("cancel all my meetings tomorrow", runs), undefined);
  assert.equal(control("stop the music in all rooms", runs), undefined);
  assert.deepEqual(control("stop all of them", runs), { kind: "stop", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("stop everything you're doing", runs), { kind: "stop", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("cancel both", runs.slice(0, 2)), { kind: "stop", runs: ["table", "desk"] });
  assert.equal(control("stop", []), undefined);
});

test("voice asks how one run or all of them are going", () => {
  assert.deepEqual(control("how's the booking going?", runs), { kind: "status", runs: ["table"] });
  assert.deepEqual(control("is the desk search done", runs), { kind: "status", runs: ["desk"] });
  assert.deepEqual(control("what are my agents doing", runs), { kind: "status", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("how's it going", runs), { kind: "status", runs: ["inbox", "table", "desk"] });
});

test("other questions and requests start a run of their own", () => {
  assert.equal(control("what's the weather today", runs), undefined);
  assert.equal(control("what time is it", runs), undefined);
  assert.equal(control("play some jazz on Spotify", runs), undefined);
  assert.equal(control("open the desk lamp app", runs), undefined);
});

test("while Remy waits on a yes or no, a bare stop or a correction answers it instead of steering", () => {
  assert.equal(control("cancel", runs, true), undefined);
  assert.equal(control("no, don't send it", runs, true), undefined);
  assert.equal(control("actually yes, send it", runs, true), undefined);
  assert.deepEqual(control("stop the desk one", runs, true), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("stop everything", runs, true), { kind: "stop", runs: ["inbox", "table", "desk"] });
});

test("no, don't stop is not a correction and leaves an actual decline to its question", () => {
  for (const text of ["no, don’t stop the table", "no don't stop the table", "no dont stop the table", "no do not stop the table"]) {
    assert.deepEqual(control(text, runs), { kind: "keep" });
    assert.equal(control(text, runs, true), undefined);
  }
  assert.deepEqual(control("no, make it 9 instead", runs), { kind: "redirect", run: "inbox" });
});

test("an ordinary decline does not take a named Stop or a new request for an answer", () => {
  for (const answer of ["No", "Cancel", "Stop", "Cancel, not now", "No, cancel the message, not now", "No, don't send it"]) {
    assert.equal(pendingReply(answer, runs)?.kind, "decline", answer);
  }
  for (const request of ["Stop the desk one", "Stop everything", "Stop the table, not the desk", "Stop the call", "Cancel my meetings", "No, cancel my meetings", "No, make it 9 instead", "Yes"]) {
    assert.equal(pendingReply(request, runs), undefined, request);
  }
});

test("a No with a cancellation steers a named task only when a target survives", () => {
  const search = { id: "search", request: "Search my messages for the tracking number", label: "Tracking number", started: 1 };
  const message = { id: "draft", request: "Draft a message to Dana", label: "Message Dana", started: 2 };
  const card = stopAction({ tool: "messages_send", request: "Text Sam hello" });
  assert.equal(pendingReply("No, cancel the message", [search], card)?.kind, "decline");
  assert.equal(pendingReply("Cancel the message", [search], stopAction({ tool: "move_event" })), undefined);
  assert.equal(pendingReply("Stop the call", [search], card), undefined);
  for (const text of ["No, cancel the message, not the search.", "Cancel the message not the search"]) {
    assert.equal(pendingReply(text, [search], card)?.kind, "decline");
    assert.deepEqual(pendingReply(text, [search, message], card), { kind: "stop", runs: ["draft"] });
    assert.deepEqual(control(text, [search, message], true), { kind: "stop", runs: ["draft"] });
  }
  const both = [{ ...search, label: runLabel(search.request) }, message];
  assert.deepEqual(control("Stop the messages, not the search", both, true), { kind: "stop", runs: ["draft"] });
  assert.deepEqual(control("Stop messages, not my notes", both, true), { kind: "clarify" });
});

test("the first word of a held message is not part of the recipient name", () => {
  for (const [channel, tool, args] of [
    ["text", "messages_send", { chat: "Sam", text: "Woods is late" }],
    ["email", "GMAIL_SEND_EMAIL", { recipient_email: "Sam@example.test", body: "Woods is late" }],
  ] as const) {
    const request = `${channel} Sam Woods is late`;
    const card = stopAction({ tool, request, recipient: stopRecipient(request, args) });
    const draft = { id: "draft", request: `Draft the ${channel} to Sam Woods`, label: runLabel(request), started: 1 };
    assert.deepEqual(pendingReply(`Cancel the ${channel} to Sam Woods, not the ${channel} to Sam`, [draft], card), { kind: "stop", runs: ["draft"] });
    assert.deepEqual(pendingReply(`Cancel the ${channel} to Sam, not the ${channel} to Sam Woods`, [draft], card), { kind: "decline" });
  }
});

test("a Messages withdrawal can name the requested chat or its resolved contact", () => {
  const request = "text her that I'm outside";
  const card = stopAction({ tool: "messages_send", request, contact: "Sam", recipient: stopRecipient(request, { chat: "Samuel" }) });
  const draft = { id: "draft", request: "Draft a text to Dana", label: "Text Dana", started: 1 };
  for (const name of ["Sam", "Samuel"]) {
    assert.deepEqual(pendingReply(`Cancel the text to ${name}, not the other text`, [draft], card), { kind: "decline" });
    assert.deepEqual(pendingReply(`Cancel the texts, not the text to ${name}`, [draft], card), { kind: "stop", runs: ["draft"] });
  }
});

test("a correction replaces the newest run", () => {
  assert.deepEqual(control("no, not that one, the walnut one", runs), { kind: "redirect", run: "inbox" });
  assert.deepEqual(control("actually make it 9 instead", runs), { kind: "redirect", run: "inbox" });
  assert.equal(control("no", runs), undefined);
});

test("a stop says which stopped runs were partway through a step, since a started step can't be called back", () => {
  assert.equal(midStep([], true), "");
  assert.equal(midStep([{ name: "the grocery list one", place: "in TextEdit" }], true), "It was partway through a step in TextEdit, so that step may still finish.");
  assert.equal(midStep([{ name: "the grocery list one", place: "in TextEdit" }], false), "The grocery list one was partway through a step in TextEdit, so that step may still finish.");
  assert.equal(midStep([{ name: "the grocery list one", place: "in TextEdit" }, { name: "the dana one", place: "in Messages" }], false),
    "The grocery list one and the dana one were partway through steps in TextEdit and in Messages, so those may still finish.");
});
