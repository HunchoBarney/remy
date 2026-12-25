import { WorkerEntrypoint } from "cloudflare:workers";
import { billingAction, type BillingResult, billingSite } from "../billing.ts";
import { gitHubRoute } from "../github-pages.ts";
import { ACCOUNT, OWNER, route } from "../homes.ts";
import { linkCode } from "../links.ts";
import { edgePlace } from "../location.ts";
import { phoneRoute } from "../phone/routes.ts";
import { whoopRoute } from "../whoop-pages.ts";
import { BILLING, DIRECTORY_ROUTES, HOME, KEYED, LINE, PLACE, PROVEN, REGISTERED_KEY } from "./constants.ts";
import { installStatus, limitKey, pcSetup, runnerGate } from "./helpers.ts";
import type { Env } from "./env.ts";
import type { ConnectResult } from "./types.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/") return new Response("Remy brain\n");
    if (pathname === "/pc" && runnerGate(env)) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("GET only\n", { status: 405, headers: { allow: "GET, HEAD" } });
      const setup = pcSetup(env);
      if (setup) return new Response(setup.script, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    if (env.GITHUB_APP === "on" && pathname.startsWith("/v1/github/")) return gitHubRoute(request, () => env.HOME.get(env.HOME.idFromName(OWNER)));
    if (env.WHOOP === "on" && pathname.startsWith("/v1/whoop/")) return whoopRoute(request, () => env.HOME.get(env.HOME.idFromName(OWNER)));
    if (pathname === "/v1/apps/connected") {
      const name = url.searchParams.get("home") ?? "";
      let result: ConnectResult;
      if (name === OWNER || ACCOUNT.test(name) || /^install:[0-9a-f]{64}$/.test(name)) {
        try {
          result = await env.HOME.get(env.HOME.idFromName(name)).appsConnected(url.searchParams.get("key") ?? "", url.searchParams.get("app") ?? undefined,
            { attempt: url.searchParams.get("attempt") ?? "", account: url.searchParams.get("connected_account_id"), status: url.searchParams.get("status") });
        }
        catch { console.warn(JSON.stringify({ event: "apps_callback_failed" })); }
      }
      const message = result === "verified" ? "Connection verified. Return to Remy to check your apps."
        : result === "failed" ? "Sign-in failed. Return to Remy to try again."
        : result === "repeat" ? "That account is already connected. Nothing changed." : "Remy couldn’t verify this sign-in. Check the connection in Remy.";
      return new Response(`<!doctype html><meta charset=utf-8><title>Remy</title><p style="font:16px -apple-system,sans-serif;margin:3em">${message} You can close this tab.</p>`,
        { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    }
    const linked = /^\/link\/([^/]+)$/.exec(pathname);
    if (linked) {
      const code = linkCode(linked[1]);
      if (!code) return new Response("Not found\n", { status: 404 });
      return new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>Add a device to Remy</title><div style="font:17px -apple-system,system-ui,sans-serif;margin:3em auto;max-width:28em;padding:0 1em"><p>To add this device to your Remy home, open Remy on it and enter this code:</p><p style="font-size:2em;letter-spacing:.2em;font-weight:600">${code}</p><p><a href="remy://link?code=${code}">Open Remy</a></p><p style="color:#666">The device that showed you this code then asks you to allow it. The code works once, for 10 minutes.</p></div>`,
        { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    }
    const accountState = pathname === "/v1/account/state" || pathname === "/v1/account/state/challenge";
    const pcSignIn = /^\/v1\/account\/join(?:\/(status|cancel|complete))?$/.test(pathname);
    if (pcSignIn && env.PC_SIGN_IN !== "on") return new Response("Not found\n", { status: 404 });
    if (accountState && env.ACCOUNT_STATE !== "on") return new Response("Not found\n", { status: 404 });
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
    if (pathname.startsWith("/admin/")) {
      const { success } = (await env.ADMIN_RATE?.limit({ key: limitKey(request.headers.get("cf-connecting-ip") ?? "") })) ?? { success: false };
      if (!success) return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
      return directory.admin(request, "cli");
    }
    if (accountState || pcSignIn || DIRECTORY_ROUTES.test(pathname)) return directory.fetch(request);
    const gate = /^\/v1\/runner(?:\/join|\/git)?$/.test(pathname) ? runnerGate(env) : undefined;
    if (gate) {
      if (pathname === "/v1/runner/join") {
        const { success } = (await env.ADMIN_RATE?.limit({ key: `runner:${limitKey(request.headers.get("cf-connecting-ip") ?? "")}` })) ?? { success: false };
        if (!success) return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
      }
      return gate.fetch(request);
    }
    if (pathname.startsWith("/v1/phone/")) {
      const lines = env.PHONE_LINE;
      if (!lines) return new Response("Remy's phone isn't set up on this Brain.\n", { status: 404 });
      return phoneRoute(request, env, () => lines.get(lines.idFromName(OWNER)));
    }
    if (pathname !== "/v1/node") return new Response("Not found\n", { status: 404 });
    const home = (name: string) => env.HOME.get(env.HOME.idFromName(name));
    const found = await route(request, { checkInstall: installStatus(env), directory: { home: (install) => directory.home(install), proof: (install, sent) => directory.deviceProof(install, "node", sent) } });
    if ("refused" in found) {
      return new Response(`${found.reason}\n`, { status: found.refused, headers: found.code ? { "x-remy-refused": found.code } : {} });
    }
    const headers = new Headers(request.headers);
    headers.set(BILLING, found.install);
    headers.set(HOME, found.home);
    headers.delete(LINE);
    headers.delete(KEYED);
    if (found.keyed) headers.set(KEYED, "1");
    headers.delete(REGISTERED_KEY);
    if (found.registeredKey) headers.set(REGISTERED_KEY, found.registeredKey);
    headers.delete(PROVEN);
    if (found.proven) headers.set(PROVEN, found.proven);
    headers.delete(PLACE);
    const place = edgePlace(request.cf);
    if (place) headers.set(PLACE, encodeURIComponent(JSON.stringify(place)));
    return home(found.home).fetch(new Request(request, { headers }));
  },
};

/**
 * The owner's dashboard (the remy-admin Worker) reaches the admin routes only through this entrypoint, bound by
 * service binding: nothing from the internet can call it, so the binding is what authenticates the caller.
 */
export class BrainAdmin extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith("/admin/")) return new Response("Not found\n", { status: 404 });
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).admin(request, "binding");
  }
}

export class BillingSite extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const respond = (body: BillingResult, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    if (!billingSite(this.env) || request.method !== "POST" || new URL(request.url).pathname !== "/session") {
      return respond({ error: "billing_unavailable" }, 404);
    }
    if (Number(request.headers.get("content-length") ?? 0) > 512) return respond({ error: "invalid_request" }, 400);
    const text = await request.text();
    if (text.length > 512) return respond({ error: "invalid_request" }, 400);
    let input: { code?: unknown };
    try { input = JSON.parse(text); } catch { return respond({ error: "invalid_request" }, 400); }
    const action = billingAction(input);
    if (!action) return respond({ error: "invalid_request" }, 400);
    const result = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).redeemBilling(input.code, action);
    return respond(result, !("error" in result) ? 200 : result.error === "expired" ? 410 : result.error === "billing_unavailable" ? 503 : 409);
  }
}
