/**
 * The few pages his browser sees while he connects WHOOP. The Worker hands each request to the owner's home, which
 * decides; nothing here holds or shows a credential or a reading.
 */

import { escape, STYLE } from "./github-pages.ts";
import type { Whoop, WhoopStep } from "./whoop.ts";

export interface WhoopEnv {
  /** "on" turns the WHOOP connection on for the owner's home; unset is off. */
  WHOOP?: string;
  /** His own WHOOP developer app (Worker secrets). The secret also seals his sign-in in the home's storage. */
  WHOOP_CLIENT_ID?: string;
  WHOOP_CLIENT_SECRET?: string;
}
/** What the owner's home answers. */
export interface WhoopHome {
  whoopPage(page: string, query: Record<string, string>, cookie?: string): Promise<WhoopStep>;
}

const COOKIE = "__Host-remy-whoop";
const VALUE = /^[\w-]{43}$/;
const PATHS: Record<string, string> = { "/v1/whoop/start": "start", "/v1/whoop/callback": "callback" };
const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

function rendered(step: WhoopStep, status = 200): Response {
  const cookie: Record<string, string> = step.cookie ? { "set-cookie": `${COOKIE}=${step.cookie}; Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax` } : {};
  if ("go" in step) return new Response(null, { status: 303, headers: { ...HEADERS, ...cookie, location: step.go } });
  const body = `<h1>${escape(step.say)}</h1>${step.more ? `<p>${escape(step.more)}</p>` : ""}${step.again ? `<p><a class=button href="${escape(step.again)}">Try again</a></p>` : ""}`;
  return new Response(`<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width"><title>WHOOP and Remy</title><style>${STYLE}</style>${body}`, {
    status: status === 200 && !step.ok && !step.again ? 400 : status,
    headers: { ...HEADERS, ...cookie, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" },
  });
}

/** The home's side of a page: the step its address stands for. */
export const whoopStep = (whoop: Whoop, name: string, query: Record<string, string>, cookie?: string): Promise<WhoopStep> =>
  name === "start" ? whoop.start(query.ticket, cookie) : whoop.callback(query, cookie);

/** Answers /v1/whoop/*, or 404. Only reached while WHOOP is on. */
export async function whoopRoute(request: Request, home: () => WhoopHome): Promise<Response> {
  const url = new URL(request.url);
  const name = Object.hasOwn(PATHS, url.pathname) ? PATHS[url.pathname] : undefined;
  if (!name || request.method !== "GET") return new Response("Not found\n", { status: 404 });
  const cookie = (request.headers.get("cookie") ?? "").split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const query = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, value.slice(0, 2000)]));
  try {
    return rendered(await home().whoopPage(name, query, cookie && VALUE.test(cookie) ? cookie : undefined));
  } catch (error) {
    console.error(JSON.stringify({ event: "whoop_page_failed", page: name, error: error instanceof Error ? error.name : "error" }));
    return rendered({ say: "Something went wrong.", more: "Nothing changed. Go back to Remy and choose Connect again." }, 500);
  }
}
