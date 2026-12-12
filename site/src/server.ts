import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { env } from "cloudflare:workers";
import { handleReservations } from "@/lib/reservations.server";
import { contentSecurityPolicy, securityHeaders } from "@/lib/security-headers";
import {
  isStagingBillingPreview,
  type StagingBillingEnv,
} from "@/lib/staging-billing";
import { env as billingEnv } from "cloudflare:workers";

declare module "@tanstack/react-start" {
  interface Register {
    server: { requestContext: { nonce: string } };
  }
}

export default createServerEntry({
  async fetch(request, opts) {
    const nonce = btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))),
    );
    const path = new URL(request.url).pathname;
    const reservationAction =
      path === "/api/reservations"
        ? "submit"
        : path === "/api/reservations/confirm"
          ? "confirm"
          : path === "/api/reservations/leave"
            ? "leave"
            : null;
    const response = reservationAction
      ? await handleReservations(request, env, reservationAction)
      : await handler.fetch(request, {
          ...opts,
          context: { ...opts?.context, nonce },
        });
    if (import.meta.env.DEV) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(securityHeaders)) {
      if (name !== "Referrer-Policy" || !headers.has(name)) {
        headers.set(name, value);
      }
    }
    if (isStagingBillingPreview(billingEnv as Env & StagingBillingEnv)) {
      headers.set("X-Robots-Tag", "noindex, nofollow");
    }
    if (headers.get("content-type")?.startsWith("text/html")) {
      headers.set(
        "Content-Security-Policy",
        contentSecurityPolicy(`'nonce-${nonce}'`, {
          allowTurnstile: new URL(request.url).pathname !== "/billing",
        }),
      );
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
});
