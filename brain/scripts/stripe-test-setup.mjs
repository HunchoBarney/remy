import { pathToFileURL } from "node:url";

const VERSION = "2025-03-31.basil";
const WEBHOOK = "https://jarvis-keys-billing-test.gokayakusa.workers.dev/v1/stripe/webhook";
const EVENTS = [
  "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
  "customer.subscription.paused", "customer.subscription.resumed",
  "invoice.paid", "invoice.payment_failed",
  "checkout.session.completed", "checkout.session.async_payment_succeeded",
];
const SCOPE = "remy_gate4_staging_v1";
const CATALOG = [
  ["STRIPE_PRICE_REMY_MONTH", "remy", "Remy", 3000, "month"],
  ["STRIPE_PRICE_REMY_YEAR", "remy", "Remy", 30000, "year"],
  ["STRIPE_PRICE_PRO_MONTH", "pro", "Remy Pro", 10000, "month"],
  ["STRIPE_PRICE_MAX_MONTH", "max", "Remy Max", 20000, "month"],
];

function stripe(key, send) {
  if (!/^rk_test_[A-Za-z0-9_]+$/.test(key ?? "")) {
    throw new Error("Stopped locally before any Stripe request. Use a restricted Stripe test key (rk_test_) from the sandbox account’s API keys → Create secret key → Choose how you’ll use this key → Assign permissions to your key → Custom permissions. Do not use a default or full-access key.");
  }
  return (path, form, operation) => send(`https://api.stripe.com/v1/${path}`, {
    method: form ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${key}`,
      "stripe-version": VERSION,
      ...(form ? { "idempotency-key": `${SCOPE}-${operation}` } : {}),
    },
    ...(form ? { body: new URLSearchParams(form) } : {}),
  });
}

export async function provision(key, send = fetch) {
  const request = stripe(key, send);
  const json = async (route, operation, form) => {
    const reply = await request(route, form, operation);
    if (!reply.ok) throw new Error(`${operation}: Stripe returned HTTP ${reply.status}.`);
    return JSON.parse(await reply.text(), (field, value) => field === "secret" ? undefined : value);
  };
  const testObject = (value, id) => {
    if (!value || value.livemode !== false || typeof value.id !== "string" || !id.test(value.id)) {
      throw new Error("Unexpected Stripe sandbox object.");
    }
    return value;
  };
  const ensure = async (route, operation, form, idPattern, existing) => {
    if (existing != null) return testObject(existing, idPattern);
    const created = testObject(await json(route, operation, form), idPattern);
    const saved = testObject(await json(`${route}/${created.id}`, `verify-${operation}`), idPattern);
    if (saved.id !== created.id) throw new Error(`Unexpected ${operation} ID after creation.`);
    return saved;
  };
  const prices = {};
  for (const [name, product, label, amount, interval] of CATALOG) {
    const id = `${SCOPE}_${product}`;
    if (interval === "month") {
      const body = { id, name: label, tax_code: "txcd_10103100" };
      const existing = await request(`products/${id}`);
      if (!existing.ok && existing.status !== 404) {
        throw new Error(`find-product-${product}: Stripe returned HTTP ${existing.status}.`);
      }
      const saved = existing.status === 404
        ? await json("products", `product-${product}`, body)
        : await existing.json();
      if (!saved || saved.id !== id || saved.livemode !== false || saved.active !== true ||
          saved.name !== label || saved.tax_code !== body.tax_code) {
        throw new Error(`Check the sandbox product for ${label}.`);
      }
    }
    const lookup = `${id}_${interval}`;
    const { data } = await json(`prices?lookup_keys%5B%5D=${lookup}&limit=2`, `find-${product}-${interval}`);
    if (!Array.isArray(data) || data.length > 1) throw new Error("Unexpected sandbox Price lookup result.");
    const price = await ensure("prices", `price-${product}-${interval}`, {
      product: id, unit_amount: String(amount), currency: "usd", "recurring[interval]": interval,
      tax_behavior: "exclusive", lookup_key: lookup,
    }, /^price_[A-Za-z0-9]+$/, data[0]);
    if (price.product !== id || price.lookup_key !== lookup || price.unit_amount !== amount || price.currency !== "usd" ||
        price.tax_behavior !== "exclusive" || price.transform_quantity !== null || price.active !== true ||
        price.recurring?.interval !== interval || price.recurring.interval_count !== 1 || price.recurring.usage_type !== "licensed") {
      throw new Error(`Check the sandbox Price for ${label} (${interval}).`);
    }
    prices[name] = price.id;
  }

  const find = async (path, operation, match) => {
    let cursor = "";
    for (;;) {
      const { data, has_more } = await json(`${path}?limit=100${cursor ? `&starting_after=${encodeURIComponent(cursor)}` : ""}`, operation);
      if (!Array.isArray(data)) throw new Error(`Unexpected ${operation} result.`);
      const found = data.find(match);
      if (found || !has_more) return found;
      const next = data.at(-1)?.id;
      if (typeof next !== "string" || !next || next === cursor) throw new Error(`Unexpected ${operation} cursor.`);
      cursor = next;
    }
  };

  const existingPortal = await find("billing_portal/configurations", "find-portal", (item) => item.metadata?.remy_scope === SCOPE);
  const portal = await ensure("billing_portal/configurations", "portal", {
    "metadata[remy_scope]": SCOPE,
    "features[subscription_cancel][enabled]": "true",
    "features[subscription_cancel][mode]": "at_period_end",
    "features[subscription_update][enabled]": "false",
    "features[payment_method_update][enabled]": "true",
    "features[invoice_history][enabled]": "true",
  }, /^bpc_[A-Za-z0-9]+$/, existingPortal);
  if (portal.metadata?.remy_scope !== SCOPE || !portal.active || !portal.features?.subscription_cancel?.enabled ||
      portal.features.subscription_cancel.mode !== "at_period_end" || portal.features.subscription_update?.enabled ||
      !portal.features.payment_method_update?.enabled || !portal.features.invoice_history?.enabled) {
    throw new Error("Check the gate's existing sandbox Portal configuration.");
  }

  const existingEndpoint = await find("webhook_endpoints", "find-webhook", (item) => item.url === WEBHOOK);
  const endpoint = await ensure("webhook_endpoints", "webhook", [
    ["url", WEBHOOK], ["api_version", VERSION], ...EVENTS.map((event) => ["enabled_events[]", event]),
  ], /^we_[A-Za-z0-9]+$/, existingEndpoint);
  if (endpoint.url !== WEBHOOK || endpoint.api_version !== VERSION || endpoint.status !== "enabled" ||
      !Array.isArray(endpoint.enabled_events) || endpoint.enabled_events.length !== EVENTS.length ||
      !EVENTS.every((event) => endpoint.enabled_events.includes(event))) {
    throw new Error("Check the existing staging webhook's API version, status, and events.");
  }
  return { ...prices, STRIPE_PORTAL_CONFIGURATION: portal.id, endpoint: endpoint.id };
}

export async function checkRevoked(key, send = fetch) {
  const reply = await stripe(key, send)("products?limit=1");
  await reply.body?.cancel();
  if (reply.status !== 401) throw new Error(`Expected HTTP 401 after revocation; Stripe returned HTTP ${reply.status}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const key = process.env.STRIPE_PROVISIONING_KEY;
    const mode = process.argv[2];
    if (mode === "--check-revoked") await checkRevoked(key);
    else if (mode === undefined) console.log(JSON.stringify(await provision(key)));
    else throw new Error("Unsupported setup option.");
  } catch (error) {
    console.error(error instanceof Error && !(error instanceof SyntaxError) && !(error instanceof TypeError)
      ? error.message : "Stripe provisioning failed before a valid response.");
    process.exitCode = 1;
  }
}
