import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRevoked, provision } from "../scripts/stripe-test-setup.mjs";

const key = ["rk", "test", "fixtureOnly"].join("_");
const object = (body: object) => Response.json({ livemode: false, ...body });

function sandbox() {
  const products = new Map();
  const prices = new Map();
  let portal: object | undefined;
  let webhook: object | undefined;
  const writes: { route: string; body: URLSearchParams }[] = [];
  const send = async (url: string, init: RequestInit) => {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, "https://api.stripe.com");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("stripe-version"), "2025-03-31.basil");
    assert.equal(headers.get("authorization"), `Bearer ${key}`);
    if (init.method === "GET") {
      if (pathname.startsWith("/v1/products/")) {
        const product = products.get(pathname.split("/").pop());
        return product ? Response.json(product) : new Response(null, { status: 404 });
      }
      if (pathname === "/v1/prices") {
        const price = prices.get(searchParams.get("lookup_keys[]"));
        return Response.json({ data: price ? [price] : [] });
      }
      if (pathname.startsWith("/v1/prices/")) {
        const price = [...prices.values()].find(({ id }) => pathname === `/v1/prices/${id}`);
        return price ? Response.json(price) : new Response(null, { status: 404 });
      }
      if (pathname === "/v1/billing_portal/configurations") return Response.json({ data: portal ? [portal] : [] });
      if (pathname === "/v1/billing_portal/configurations/bpc_1" && portal) return Response.json(portal);
      if (pathname === "/v1/webhook_endpoints") return Response.json({ data: webhook ? [webhook] : [] });
      if (pathname === "/v1/webhook_endpoints/we_1" && webhook) return Response.json(webhook);
    }
    assert.equal(init.method, "POST");
    assert.match(headers.get("idempotency-key") ?? "", /^remy_gate4_staging_v1-/);
    const body = init.body as URLSearchParams;
    writes.push({ route: pathname, body });
    if (pathname === "/v1/products") {
      const product = {
        id: body.get("id"), name: body.get("name"), tax_code: body.get("tax_code"), active: true, livemode: false,
      };
      products.set(product.id, product);
      return object(product);
    }
    if (pathname === "/v1/prices") {
      const price = {
        id: `price_${prices.size + 1}`, product: body.get("product"), unit_amount: Number(body.get("unit_amount")),
        currency: body.get("currency"), lookup_key: body.get("lookup_key"), tax_behavior: body.get("tax_behavior"),
        recurring: { interval: body.get("recurring[interval]"), interval_count: 1, usage_type: "licensed" },
        transform_quantity: null, active: true, livemode: false,
      };
      prices.set(body.get("lookup_key"), price);
      return object(price);
    }
    if (pathname === "/v1/billing_portal/configurations") {
      portal = {
        id: "bpc_1", livemode: false, active: true, metadata: { remy_scope: body.get("metadata[remy_scope]") },
        features: {
          subscription_cancel: { enabled: true, mode: body.get("features[subscription_cancel][mode]") },
          subscription_update: { enabled: body.get("features[subscription_update][enabled]") !== "false" },
          payment_method_update: { enabled: true }, invoice_history: { enabled: true },
        },
      };
      return object(portal);
    }
    assert.equal(pathname, "/v1/webhook_endpoints");
    webhook = {
      id: "we_1", livemode: false, api_version: body.get("api_version"), status: "enabled", url: body.get("url"),
      enabled_events: body.getAll("enabled_events[]"),
    };
    return object({ ...webhook, secret: "fixture-must-not-leave-the-response" });
  };
  return { send, writes, products, prices };
}

test("provisions the four test prices, staging-only webhook, and period-end cancellation once", async () => {
  const { send, writes } = sandbox();
  const result = await provision(key, send);
  assert.deepEqual(result, {
    STRIPE_PRICE_REMY_MONTH: "price_1", STRIPE_PRICE_REMY_YEAR: "price_2", STRIPE_PRICE_PRO_MONTH: "price_3",
    STRIPE_PRICE_MAX_MONTH: "price_4", STRIPE_PORTAL_CONFIGURATION: "bpc_1", endpoint: "we_1",
  });
  const prices = writes.filter((call) => call.route === "/v1/prices").map(({ body }) =>
    [body.get("unit_amount"), body.get("recurring[interval]")]);
  assert.deepEqual(prices, [["3000", "month"], ["30000", "year"], ["10000", "month"], ["20000", "month"]]);
  const portal = writes.find((call) => call.route === "/v1/billing_portal/configurations")!.body;
  assert.equal(portal.get("features[subscription_cancel][mode]"), "at_period_end");
  assert.equal(portal.get("features[subscription_update][enabled]"), "false");
  const endpoint = writes.find((call) => call.route === "/v1/webhook_endpoints")!.body;
  assert.equal(endpoint.get("url"), "https://jarvis-keys-billing-test.gokayakusa.workers.dev/v1/stripe/webhook");
  assert.ok(endpoint.getAll("enabled_events[]").includes("invoice.payment_failed"));
  assert.ok(endpoint.getAll("enabled_events[]").includes("customer.subscription.deleted"));
  assert.equal(writes.length, 9);
  assert.deepEqual(await provision(key, send), result);
  assert.equal(writes.length, 9);
});

test("refuses non-restricted or live keys before sending any request", async () => {
  for (const candidate of [undefined, ["rk", "live", "fixture"].join("_"), ["sk", "test", "fixture"].join("_")]) {
    await assert.rejects(provision(candidate, async () => assert.fail("sent an API call")), /restricted Stripe test/);
  }
});

test("distinguishes a local key-type refusal from a Stripe rejection without echoing input", async () => {
  let calls = 0;
  const send = async () => { calls++; return new Response(null, { status: 401 }); };
  for (const parts of [
    ["pk", "test"], ["sk", "test"], ["rk", "live"], ["sk", "live"], ["whsec"], ["sk", "org", "test"],
  ]) {
    const candidate = [...parts, "syntheticOnly"].join("_");
    await assert.rejects(provision(candidate, send), (error: Error) => {
      assert.match(error.message, /before any Stripe request/);
      assert.match(error.message, /Create secret key.*Custom permissions/);
      assert.ok(!error.message.includes(candidate));
      return true;
    });
  }
  assert.equal(calls, 0);
});

test("reports the initial product lookup's actual HTTP status without Stripe response text or any writes", async () => {
  for (const status of [401, 403, 429, 500]) {
    const requests: string[] = [];
    await assert.rejects(provision(key, async (_url: string, init: RequestInit) => {
      requests.push(init.method!);
      return new Response("synthetic response that must not appear", { status });
    }), { message: `find-product-remy: Stripe returned HTTP ${status}.` });
    assert.deepEqual(requests, ["GET"]);
  }
});

test("refuses a reused Product with a different tax code", async () => {
  const { send, writes, products } = sandbox();
  await provision(key, send);
  products.get("remy_gate4_staging_v1_remy").tax_code = null;
  const originalWriteCount = writes.length;
  await assert.rejects(provision(key, send), /Check the sandbox product for Remy/);
  assert.equal(writes.length, originalWriteCount);
});

test("refuses reused Prices with billing settings that would charge differently", async () => {
  const { send, writes, prices } = sandbox();
  await provision(key, send);
  const lookup = "remy_gate4_staging_v1_remy_month";
  const original = prices.get(lookup);
  const originalWriteCount = writes.length;
  for (const drift of [
    { lookup_key: "unexpected" },
    { tax_behavior: "inclusive" },
    { transform_quantity: { divide_by: 2, round: "down" } },
    { recurring: { ...original.recurring, usage_type: "metered" } },
  ]) {
    prices.set(lookup, { ...original, ...drift });
    await assert.rejects(provision(key, send), /Check the sandbox Price for Remy \(month\)/);
    assert.equal(writes.length, originalWriteCount);
  }
});

test("only HTTP 401 confirms revocation", async () => {
  await checkRevoked(key, async () => new Response(null, { status: 401 }));
  await assert.rejects(checkRevoked(key, async () => new Response(null, { status: 403 })), /Expected HTTP 401/);
});

test("rejects a non-sandbox webhook readback", async () => {
  const { send } = sandbox();
  await assert.rejects(provision(key, async (url: string, init: RequestInit) => {
    const reply = await send(url, init);
    if (new URL(url).pathname === "/v1/webhook_endpoints/we_1") {
      return Response.json({ ...await reply.json(), livemode: true });
    }
    return reply;
  }), /Unexpected Stripe sandbox object/);
});

test("does not return a deleted webhook ID from a cached creation response", async () => {
  const { send } = sandbox();
  let created: Response;
  await provision(key, async (url: string, init: RequestInit) => {
    const reply = await send(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/v1/webhook_endpoints") created = reply.clone();
    return reply;
  });
  await assert.rejects(provision(key, async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/v1/webhook_endpoints") {
      return init.method === "GET" ? Response.json({ data: [] }) : created;
    }
    if (path === "/v1/webhook_endpoints/we_1") return new Response(null, { status: 404 });
    return send(url, init);
  }), /verify-webhook: Stripe returned HTTP 404/);
});
