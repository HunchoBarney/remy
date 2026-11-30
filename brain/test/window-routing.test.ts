import assert from "node:assert/strict";
import { test } from "node:test";
import { joinAppRequest, typingNote, typingText, windowNote } from "../src/tools/window.ts";

test("KAR-353: rejoin an app verb stranded at the end of a voice aside", () => {
  assert.deepEqual(joinAppRequest("Cappy", "We were talking about the app. Minimize!"), {
    text: "Minimize Cappy", aside: "We were talking about the app.",
  });
  assert.deepEqual(joinAppRequest("Google Chrome", "Context. GO BACK TO…"), {
    text: "GO BACK TO Google Chrome", aside: "Context.",
  });
  for (const verb of ["open up", "open", "launch", "reopen", "bring up", "pull up", "switch to", "go back to", "go to", "minimize", "minimise", "hide", "close", "quit"]) {
    assert.equal(joinAppRequest("Cappy", `context ${verb}.`).text, `${verb} Cappy`);
  }
  assert.equal(joinAppRequest("Show me my calendar", "Minimize").text, "Show me my calendar");
  assert.equal(joinAppRequest("Cappy", "Minimize only after I say so").text, "Cappy");
});

test("KAR-353: minimize, hide and close route to the matching window action, never open", () => {
  for (const [text, action] of [["Minimize Cappy", "minimize"], ["hide Slack", "hide_app"], ["close Safari", "close"]]) {
    const note = windowNote(text);
    assert.match(note!, new RegExp(`action "${action}"`));
    assert.match(note!, /Never open/);
  }
  assert.equal(windowNote("Open Capy"), undefined);
  assert.equal(windowNote("close it"), undefined);
});

test("KAR-353: a bare app name never turns a negated aside into a command", () => {
  for (const aside of ["do not close", "Please don't quit", "You shouldn’t minimize", "Never open", "Not now, don't bring up"]) {
    assert.deepEqual(joinAppRequest("Safari", aside), { text: "Safari", aside });
  }
});

test("KAR-353: typing fallback uses an exact front field token and never submits", () => {
  assert.equal(typingText("Type this: Mixed case."), "Mixed case.");
  assert.equal(typingText("Type this hello there"), "hello there");
  assert.equal(typingText("type a message"), "a message");
  assert.equal(typingText("Tell Sam hi"), undefined);
  assert.match(typingNote("type hello")!, /front window.*exact element_token.*Never submit|Never submit.*front window.*exact element_token/);
  assert.match(typingNote("type hello")!, /Which field should I type in\?/);
});
