import assert from "node:assert/strict";
import { test } from "node:test";
import { messagesCall, messagingNote } from "../src/tools/messages.ts";

test("asking to text someone is a Messages send, never a search", () => {
  for (const request of [
    "Thanks, dude Can you text Jascar and Lolly \"What's up\"",
    "Message Sam that I'm running late",
    "text my mom happy birthday",
    "Send Jaskarn Lally a message saying what's up",
    "send a text to 503 555 0100 saying hi",
    "Tell Priya I'll be there at 6",
    "iMessage Biggest K good game",
  ]) {
    const note = messagingNote(request);
    assert.ok(note?.includes("messages tool with action send"), request);
    assert.ok(note?.includes("Don't use web_search"), request);
  }
});

test("other requests about text or messages get no note", () => {
  for (const request of [
    "read my messages from Sam",
    "what's the weather in Tualatin",
    "tell me a joke",
    "search for text editors for Mac",
    "copy this text into a note",
    "open Messages",
    "What's in my email",
    "open Text Edit",
    "make the Text Size bigger",
    "Message Sam on Slack",
    "send a message to the team on WhatsApp",
    "email Sam that I'm late",
    "Read the message Sam sent me",
    "What does the text Sam sent me mean?",
    "read my last text Mom sent",
  ]) assert.equal(messagingNote(request), undefined, request);
});

test("him, her, them and this person resolve to the person just discussed, or the chat on screen", () => {
  for (const request of [
    "All right. You see, it's text text him right there. That's the correct person",
    "now type what's up. Can you say his name Send him a message, say what's up",
    "text her that I'm outside",
    "tell them dinner's ready",
    "message this person hello",
  ]) {
    const note = messagingNote(request) ?? "";
    assert.ok(note.includes("person just discussed"), request);
    assert.ok(note.includes("leave chat out"), request);
  }
  assert.ok(!messagingNote("text Sam hello")?.includes("person just discussed"));
});

test("a send without a name goes to the chat open in Messages, and says so", () => {
  assert.deepEqual(messagesCall({ action: "send", text: "What's up?" }),
    ["messages_send", { text: "What's up?" }, "Messaging the chat open in Messages"]);
  assert.deepEqual(messagesCall({ action: "send", chat: " ", text: "hi" }),
    ["messages_send", { chat: " ", text: "hi" }, "Messaging the chat open in Messages"]);
  assert.deepEqual(messagesCall({ action: "send", chat: "Jaskarn Lally", text: "What's up?", final: true }),
    ["messages_send", { chat: "Jaskarn Lally", text: "What's up?", final: true }, "Messaging Jaskarn Lally"]);
  assert.deepEqual(messagesCall({ action: "read" }), ["messages_read", {}, "Reading the chat open in Messages"]);
});
