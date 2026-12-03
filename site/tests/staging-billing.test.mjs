import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createStagingBillingRequest,
  handleStagingBilling,
} from "../src/lib/staging-billing.ts";

const origin = "https://preview.example.test";
const code = "synthetic_handoff_not_a_real_token_123456789";
const checkout = { code, action: "checkout", plan: "remy", interval: "month" };

test("the browser POST preserves Origin without sending the page URL or following redirects", async () => {
  for (const billing of [checkout, { code, action: "portal" }]) {
    const req = createStagingBillingRequest(origin, billing);
    assert.equal(req.url, `${origin}/api/staging-billing`);
    assert.equal(req.method, "POST");
    assert.equal(req.mode, "same-origin");
    assert.equal(req.referrer, "");
    assert.equal(req.referrerPolicy, "strict-origin");
    assert.equal(req.redirect, "error");
    assert.equal(req.cache, "no-store");
    assert.equal(req.headers.get("content-type"), "application/json");
    assert.deepEqual(await req.json(), billing);
  }
});

function request(
  body = JSON.stringify(checkout),
  headers = {},
  method = "POST",
) {
  return new Request(`${origin}/api/staging-billing`, {
    method,
    headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    ...(method === "POST" ? { body, duplex: "half" } : {}),
  });
}

function setup(respond) {
  const calls = [];
  return {
    calls,
    env: {
      STAGING_BILLING: "stripe-test",
      BILLING_BRAIN: {
        async fetch(req) {
          calls.push({
            url: req.url,
            method: req.method,
            redirect: req.redirect,
            headers: Object.fromEntries(req.headers),
            body: await req.json(),
          });
          return respond?.();
        },
      },
    },
  };
}

test("fails closed without both staging settings", async () => {
  const { env, calls } = setup();
  for (const config of [
    {},
    { STAGING_BILLING: env.STAGING_BILLING },
    { BILLING_BRAIN: env.BILLING_BRAIN },
    { ...env, STAGING_BILLING: "production" },
  ]) {
    const res = await handleStagingBilling(request(), config);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal(calls.length, 0);
});

test("requires POST, its own Origin, and JSON", async () => {
  const { env, calls } = setup();
  for (const [req, status] of [
    [request(undefined, {}, "GET"), 405],
    [request(undefined, {}, "OPTIONS"), 405],
    [new Request(`${origin}/api/staging-billing`, { method: "POST" }), 403],
    [request(undefined, { Origin: "null" }), 403],
    [request(undefined, { Origin: "https://other.example.test" }), 403],
    [request(undefined, { "Content-Type": "application/jsonp" }), 415],
  ]) {
    const res = await handleStagingBilling(req, env);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  }
  assert.equal(calls.length, 0);
});

test("rejects malformed payloads, extra fields, and unavailable offers", async () => {
  const { env, calls } = setup();
  const invalid = [
    "[]",
    "{",
    ...[
      { ...checkout, code: "tiny" },
      { ...checkout, code: `${code}\n` },
      { ...checkout, code: "x".repeat(129) },
      { ...checkout, accountId: "other" },
      { ...checkout, priceId: "other" },
      { ...checkout, returnUrl: origin },
      { ...checkout, secret: "other" },
      { ...checkout, action: "portal" },
      { ...checkout, plan: "pro", interval: "year" },
      { ...checkout, plan: "max", interval: "year" },
      { ...checkout, interval: undefined },
      { code, action: "portal", plan: "remy" },
    ].map((body) => JSON.stringify(body)),
  ];
  for (const body of invalid) {
    assert.equal((await handleStagingBilling(request(body), env)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("enforces the byte limit with and without a Content-Length declaration", async () => {
  const { env, calls } = setup();
  const over = JSON.stringify(checkout).padEnd(1025);
  for (const req of [
    request(over, { "Content-Length": "1025" }),
    request(over, { "Content-Length": "100" }),
    request(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(over.slice(0, 800)));
          controller.enqueue(encoder.encode(over.slice(800)));
          controller.close();
        },
      }),
    ),
  ]) {
    assert.equal((await handleStagingBilling(req, env)).status, 413);
  }
  assert.equal(calls.length, 0);
});

test("forwards only the four offers or portal over the private binding", async () => {
  for (const payload of [
    checkout,
    { ...checkout, interval: "year" },
    { ...checkout, plan: "pro" },
    { ...checkout, plan: "max" },
    { code, action: "portal" },
  ]) {
    const host = payload.action === "portal" ? "billing" : "checkout";
    const url = `https://${host}.stripe.com/test/session`;
    const { env, calls } = setup(() => Response.json({ url }));
    const res = await handleStagingBilling(
      request(JSON.stringify(payload), {
        Cookie: "synthetic-cookie=omitted",
        "Content-Type": "application/json; charset=UTF-8",
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.deepEqual(await res.json(), { url });
    assert.deepEqual(calls, [
      {
        url: "https://billing.internal/session",
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: payload,
      },
    ]);
  }
});

test("accepts only the action's exact HTTPS Stripe host and hides upstream details", async () => {
  for (const url of [
    "http://checkout.stripe.com/test",
    "https://billing.stripe.com/test",
    "https://checkout.stripe.com.example.test",
    "https://checkout.stripe.com:444/test",
    "https://tester@checkout.stripe.com/test",
    "https://checkout.stripe.com@other.example.test",
    "//checkout.stripe.com/test",
  ]) {
    const { env } = setup(() => Response.json({ url }));
    const res = await handleStagingBilling(request(), env);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "billing_unavailable" });
  }
  for (const [upstream, response, error] of [
    [410, 410, "expired_link"],
    [400, 502, "billing_unavailable"],
    [302, 502, "billing_unavailable"],
  ]) {
    const { env } = setup(() =>
      Response.json({ error: code }, { status: upstream }),
    );
    const res = await handleStagingBilling(request(), env);
    assert.equal(res.status, response);
    assert.deepEqual(await res.json(), { error });
  }
  const { env } = setup(() => {
    throw new Error(code);
  });
  const res = await handleStagingBilling(request(), env);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "billing_unavailable" });
});

test("only exposes the known checkout conflict and strips upstream data", async () => {
  const alreadySubscribed = { error: "already_subscribed" };
  for (const [payload, body, upstreamStatus, status] of [
    [checkout, { ...alreadySubscribed, internal: code }, 409, 409],
    [checkout, { ...alreadySubscribed, internal: code.repeat(30) }, 409, 502],
    [checkout, { error: code }, 409, 502],
    [checkout, alreadySubscribed, 400, 502],
    [{ code, action: "portal" }, alreadySubscribed, 409, 502],
  ]) {
    const { env } = setup(() =>
      Response.json(body, { status: upstreamStatus }),
    );
    const res = await handleStagingBilling(
      request(JSON.stringify(payload)),
      env,
    );
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(
      await res.json(),
      status === 409 ? alreadySubscribed : { error: "billing_unavailable" },
    );
  }
});
