import assert from "node:assert/strict";
import test from "node:test";
import { CodexPlan } from "../src/plan.ts";

const provider = {
  driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready",
  auth: { status: "authenticated", type: "chatgpt", subscriptionSharing: true },
  models: [{ slug: "model-a" }],
};

test("a badge, CLI login, stale catalog or failed managed probe cannot start a turn", () => {
  const changes = [];
  const plan = new CodexPlan((value) => changes.push(value));
  for (const patch of [
    { auth: { status: "authenticated", label: "ChatGPT" } },
    { auth: { ...provider.auth, subscriptionSharing: false } },
    { auth: { status: "authenticated", subscriptionSharing: true }, status: "error", models: [] },
    { modelsRetained: true }, { models: [] }, { enabled: false }, { installed: false },
    { instanceId: "other" }, { driver: "other" }, { status: "warning" },
  ]) {
    assert.equal(plan.require(provider, "model-a"), provider);
    assert.throws(() => plan.require({ ...provider, ...patch }), { code: "authRequired" });
    assert.notEqual(changes.at(-1), "managed");
    assert.throws(() => plan.requireCurrent(), { code: "authRequired" });
  }
  assert.throws(() => plan.require(provider, "model-b"), { code: "unsupported" });
  assert.throws(() => plan.require(), { code: "authRequired" });
  assert.equal(changes.at(-1), undefined);
});

test("refusal and exhaustion survive catalog refresh until sign-out and a new probe", () => {
  for (const [outcome, route, code] of [["authenticationRequired", "refused", "authRequired"], ["limitReached", "limited", "limitReached"]]) {
    const changes = [];
    const plan = new CodexPlan((value) => changes.push(value));
    plan.require(provider);
    plan.ended(outcome);
    assert.throws(() => plan.requireCurrent(), { code });
    assert.throws(() => plan.require(provider), { code });
    plan.observe({ ...provider, auth: { status: "unauthenticated" } });
    assert.throws(() => plan.require(provider), { code });
    plan.observe();
    assert.throws(() => plan.require(provider), { code });
    const old = plan.refusalVersion;
    plan.ended(outcome);
    assert.throws(() => plan.signedOut(old), { code: "stale" });
    plan.signedOut(plan.refusalVersion);
    assert.throws(() => plan.require(provider), { code: "authRequired" });
    plan.signedIn();
    plan.require(provider);
    assert.deepEqual(changes, ["managed", route, undefined, "managed"]);
  }
});
