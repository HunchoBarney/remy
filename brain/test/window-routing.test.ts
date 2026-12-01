import assert from "node:assert/strict";
import { test } from "node:test";
import { windowNote } from "../src/tools/window.ts";

test("KAR-353: minimize, hide and close route to the matching window action, never open", () => {
  for (const [text, action] of [["Minimize Cappy", "minimize"], ["hide Slack", "hide_app"], ["close Safari", "close"]]) {
    const note = windowNote(text);
    assert.match(note!, new RegExp(`action "${action}"`));
    assert.match(note!, /Never open/);
  }
  assert.equal(windowNote("Open Capy"), undefined);
  assert.equal(windowNote("close it"), undefined);
});
