export type BillingChoice =
  | { action: "portal" }
  | { action: "checkout"; plan: "remy"; interval: "month" | "year" }
  | { action: "checkout"; plan: "pro" | "max"; interval: "month" };

type BillingRequest = BillingChoice & { code: string };

export type StagingBillingEnv = {
  STAGING_BILLING?: string;
  BILLING_BRAIN?: Pick<Fetcher, "fetch">;
};

export const billingHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};

export function isStagingBillingPreview(env: StagingBillingEnv) {
  return env.STAGING_BILLING === "stripe-test";
}

export function getBillingBrain(env: StagingBillingEnv) {
  if (
    isStagingBillingPreview(env) &&
    typeof env.BILLING_BRAIN?.fetch === "function"
  ) {
    return env.BILLING_BRAIN;
  }
}

export function isBillingCode(code: unknown): code is string {
  return (
    typeof code === "string" &&
    code.length >= 22 &&
    code.length <= 128 &&
    !/[^A-Za-z0-9_-]/.test(code)
  );
}

export function createStagingBillingRequest(
  origin: string,
  billing: BillingRequest,
) {
  return new Request(new URL("/api/staging-billing", origin), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(billing),
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    referrer: "",
    referrerPolicy: "strict-origin",
    signal: AbortSignal.timeout(20_000),
  });
}

export function getStripeUrl(
  action: BillingChoice["action"],
  candidate: unknown,
) {
  if (typeof candidate !== "string") return;
  const host =
    action === "checkout" ? "checkout.stripe.com" : "billing.stripe.com";
  try {
    const url = new URL(candidate);
    if (
      url.protocol === "https:" &&
      url.host === host &&
      !url.username &&
      !url.password
    ) {
      return url.href;
    }
  } catch {}
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseBillingRequest(value: unknown): BillingRequest | undefined {
  if (!isObject(value)) return;
  const { code, action, plan, interval } = value;
  if (!isBillingCode(code)) return;
  const fields = Object.keys(value).length;
  if (action === "portal" && fields === 2) return { code, action };
  if (action !== "checkout" || fields !== 4) return;
  if (plan === "remy" && (interval === "month" || interval === "year")) {
    return { code, action, plan, interval };
  }
  if ((plan === "pro" || plan === "max") && interval === "month") {
    return { code, action, plan, interval };
  }
}

async function readJson(message: Request | Response, limit: number) {
  const length = message.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    return { status: 413 } as const;
  }
  const reader = message.body?.getReader();
  if (!reader) return { status: 400 } as const;
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        return { status: 413 } as const;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
    );
    return { status: 200, value } as const;
  } catch {
    return { status: 400 } as const;
  } finally {
    reader.releaseLock();
  }
}

function json(body: object, status: number, headers?: Record<string, string>) {
  return Response.json(body, {
    status,
    headers: { ...billingHeaders, ...headers },
  });
}

export async function handleStagingBilling(
  request: Request,
  env: StagingBillingEnv,
) {
  const brain = getBillingBrain(env);
  if (!brain) return json({ error: "not_found" }, 404);
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  }
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return json({ error: "forbidden" }, 403);
  }
  const mediaType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return json({ error: "unsupported_media_type" }, 415);
  }
  const body = await readJson(request, 1024);
  if (body.status === 413) return json({ error: "request_too_large" }, 413);
  const billing = body.status === 200 && parseBillingRequest(body.value);
  if (!billing) return json({ error: "invalid_request" }, 400);

  try {
    const response = await brain.fetch(
      new Request("https://billing.internal/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(billing),
        redirect: "manual",
      }),
    );
    if (response.status === 410) return json({ error: "expired_link" }, 410);
    if (billing.action === "checkout" && response.status === 409) {
      const conflict = await readJson(response, 1024);
      if (
        conflict.status === 200 &&
        isObject(conflict.value) &&
        conflict.value.error === "already_subscribed"
      ) {
        return json({ error: "already_subscribed" }, 409);
      }
    }
    if (response.status === 200) {
      const body = await readJson(response, 8192);
      if (body.status === 200 && isObject(body.value)) {
        const url = getStripeUrl(billing.action, body.value.url);
        if (url) return json({ url }, 200);
      }
    }
  } catch {
    return json({ error: "billing_unavailable" }, 502);
  }
  return json({ error: "billing_unavailable" }, 502);
}
