import { test } from "node:test";
import assert from "node:assert/strict";
import { ComposioError, settle } from "../src/apps.ts";
import { Refusal } from "../src/calendar.ts";
import { actionFailed, failureCode, windowFailure } from "../src/failure.ts";
import { failedReply } from "../src/keys.ts";

test("KAR-501: a Home request failure names what failed, why, and what to do", () => {
  assert.equal(windowFailure("feed.get", new Refusal("Couldn't load the feed. Try again.")), "Couldn't load the feed. Try again.");
  assert.equal(windowFailure("feed.get", { code: "daily_limit" }), "You've reached today's limit. It resets at midnight UTC.");
  assert.equal(windowFailure("feed.get", new ComposioError(401, "/execute", "x")), "Couldn't load what needs you: an app signed Remy out. Reconnect it at the top of Home.");
  assert.equal(windowFailure("calendar.get", new ComposioError(503, "/execute", "x")), "Couldn't load your calendar: Remy's app service didn't answer. Try again in a minute.");
  assert.equal(windowFailure("memory.update", new TypeError("fetch failed")), "Couldn't update Remy's memory: Remy's servers didn't answer in time. Try again in a minute.");
  assert.equal(windowFailure("weather.get", new Error("boom")), "Couldn't get the weather: Remy hit an error on its side. Try again, and send feedback from Settings if it keeps happening.");
  assert.equal(windowFailure("feed.unmute", new Error("boom")), "Couldn't unmute that sender: Remy hit an error on its side. Try again, and send feedback from Settings if it keeps happening.");
  assert.equal(windowFailure("suggestions.settings", new TypeError("fetch failed")), "Couldn't save your suggestion settings: Remy's servers didn't answer in time. Try again in a minute.");
  assert.equal(windowFailure("unknown.type", new Error("boom")), "Couldn't do that: Remy hit an error on its side. Try again, and send feedback from Settings if it keeps happening.");
});

test("KAR-501: a failed write never says to just try again", () => {
  assert.equal(windowFailure("feed.send", new TypeError("network connection lost")), "Couldn't send that reply: Remy's servers didn't answer in time. Check whether it went through before trying again.");
  assert.equal(windowFailure("calendar.create", new Error("boom")), "Couldn't change your calendar: Remy hit an error on its side. Check whether it went through before trying again.");
  for (const type of ["tasks.create", "tasks.update", "tasks.complete"]) {
    assert.equal(windowFailure(type, new TypeError("fetch failed")), "Couldn't update your to-dos: Remy's servers didn't answer in time. Check whether it went through before trying again.", type);
  }
});

test("KAR-501: a failed approved action says why from the app's answer, never its text", () => {
  const raw = "Composio answered 401 to /execute: token has been revoked for user 123";
  const said = actionFailed("Gmail", raw);
  assert.equal(said, "Gmail signed Remy out, so it didn't go through. Reconnect Gmail at the top of Home, then ask again.");
  assert.equal(said.includes("123"), false);
  assert.equal(actionFailed("Slack", "missing_scope: insufficient permissions"), "Slack didn't give Remy permission for that, so it didn't go through. Reconnect Slack and allow access, then ask again.");
  assert.equal(actionFailed("Google Calendar", "Event not found"), "Google Calendar couldn't find that item, so nothing changed. It may have been moved or deleted.");
  assert.equal(actionFailed("Gmail", "429 Too Many Requests"), "Gmail is limiting requests right now, so it didn't go through. Try again in a few minutes.");
  assert.equal(actionFailed("Notion", "upstream 502"), "Notion didn't answer, so it didn't go through. Try again in a minute.");
  assert.equal(actionFailed("Gmail", "Invalid To header"), "Gmail rejected the details Remy sent, so it didn't go through. Ask again with the details you want.");
  assert.equal(actionFailed(undefined, "weird"), "The app turned it down without saying why, so it didn't go through. Check the app, then ask again.");
  assert.equal(actionFailed("Gmail", "Stopped before the step was sent."), "Stopped before it ran, so nothing was sent.");
  assert.equal(actionFailed("Gmail", "Cloud apps aren't available."), "Remy couldn't reach your connected apps, so nothing was sent. Try again in a minute.");
});

test("KAR-501: a spoken run failure is one sentence that names the cause", () => {
  assert.equal(failedReply(new ComposioError(401, "/execute", "x"), false), "One of your apps signed Remy out, so reconnect it at the top of Home and ask again.");
  assert.equal(failedReply(new ComposioError(502, "/execute", "x"), false), "Your connected apps didn't answer, so try again in a minute.");
  assert.equal(failedReply(new Error("boom"), false), "An error on my side stopped that, so try again or send feedback from Settings.");
  for (const error of [new ComposioError(401, "/execute", "x"), new Error("boom")]) assert.doesNotMatch(failedReply(error, false), /went wrong|didn't work/);
});

test("Composio refusing Remy's own key is Remy's fault everywhere it is said, and never sends him to reconnect", () => {
  const key = '{"message":"Invalid API key: ak_fixture*****"}';
  const refused = [new ComposioError(401, "/connected_accounts", "Couldn't read the home's app connections."), new ComposioError(403, "/toolkits", ""),
    new ComposioError(401, "/link", "x"), new ComposioError(401, "/execute", key)];
  for (const error of refused) {
    assert.equal(error.refusedRemy, true, error.path);
    assert.doesNotMatch(error.message + error.logged, /ak_fixture/);
    for (const [type, next] of [["apps.list", "Try again later"], ["apps.connect", "Try again later"], ["calendar.get", "Try again later"], ["feed.get", "Try again later"],
      ["feed.send", "Check whether it went through before trying again"], ["tasks.create", "Check whether it went through before trying again"]]) {
      assert.match(windowFailure(type, error), new RegExp(`^Couldn't .+ a problem on Remy's side, not with your account, so there's nothing to reconnect\\. ${next}`));
      assert.equal(failureCode(error), "app_service_refused_remy");
    }
    assert.match(failedReply(error, false), /a problem on my side, not with your account, so there's nothing to reconnect/);
  }
  for (const error of [new ComposioError(401, "/execute", "Auth refresh required"), new ComposioError(403, "/execute", "Insufficient Permission")]) {
    assert.equal(error.refusedRemy, false);
    assert.match(windowFailure("feed.get", error), /an app signed Remy out\. Reconnect it/);
    assert.equal(failureCode(error), "app_signed_out");
  }
});

test("an approved action that Composio refused for Remy's key doesn't blame the app", async () => {
  const result = await settle(Promise.reject(new ComposioError(401, "/execute", "Invalid API key")));
  assert.equal(result.ok, false);
  const said = actionFailed("Gmail", result.text);
  assert.match(said, /a problem on Remy's side/);
  assert.doesNotMatch(said, /Gmail|signed Remy out/);
});
