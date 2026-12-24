/**
 * The few pages his browser sees while he connects GitHub, and the address GitHub's webhooks reach. The Worker hands each
 * request to the owner's home, which decides; nothing here holds or shows a credential.
 */

import type { GitHubApp, GitHubStep } from "./github.ts";

export interface GitHubEnv {
  /** "on" turns the Remy GitHub App on for the owner's home; unset is off, and GitHub stays with Composio. */
  GITHUB_APP?: string;
  /** Seals the app's secrets and his sign-in in the home's storage (a Worker secret, at least 32 characters). */
  GITHUB_APP_KEY?: string;
}
/** What the owner's home answers. */
export interface GitHubHome {
  githubPage(page: string, query: Record<string, string>, cookie?: string): Promise<GitHubStep>;
  githubEvent(headers: { event: string | null; delivery: string | null; signature: string | null }, body: string): Promise<number>;
}

const COOKIE = "__Host-remy-github";
const VALUE = /^[\w-]{43}$/;
/** GitHub's own cap is 25 MB; the events the app asks for are far smaller. */
const EVENT_BYTES = 5 * 1024 * 1024;
const PATHS: Record<string, string> = { "/v1/github/start": "start", "/v1/github/created": "created", "/v1/github/callback": "callback", "/v1/github/installed": "installed" };

export const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const STYLE = `:root{color-scheme:light dark}body{font:17px/1.45 -apple-system,system-ui,sans-serif;margin:3em auto;max-width:28em;padding:0 1em}h1{font-size:1.35em;font-weight:600}
ul{padding-left:1.2em}.more{color:#666}button,a.button{display:inline-block;font:inherit;font-weight:600;color:#fff;background:#111;border:0;border-radius:12px;padding:.7em 1.3em;text-decoration:none;cursor:pointer}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}.more{color:#aaa}button,a.button{color:#111;background:#eee}}`;

function page(body: string, status = 200, cookie?: string): Response {
  return new Response(`<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width"><title>GitHub and Remy</title><style>${STYLE}</style>${body}`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "strict-origin", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'",
      ...(cookie ? { "set-cookie": cookieFor(cookie) } : {}),
    },
  });
}

const cookieFor = (value: string) => `${COOKIE}=${value}; Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax`;

function rendered(step: GitHubStep): Response {
  if ("go" in step) {
    return new Response(null, { status: 303, headers: { location: step.go, "cache-control": "no-store", "referrer-policy": "no-referrer", ...(step.cookie ? { "set-cookie": cookieFor(step.cookie) } : {}) } });
  }
  if ("create" in step) {
    return page(`<h1>Connect GitHub to Remy</h1><p>GitHub will make a private app that only you can use. Then you sign in and choose which repositories Remy may work in.</p>
<ul><li>Read and change code, and open pull requests, as you</li><li>Read checks and reviews</li><li>Read and update issues</li></ul>
<p>The app will also be able to change GitHub Actions and workflow files, the files that decide what GitHub runs for you. Remy uses that only when a task asks for it.</p>
<form method=post action="https://github.com/settings/apps/new?state=${encodeURIComponent(step.create.state)}"><input type=hidden name=manifest value="${escape(step.create.manifest)}"><button>Continue on GitHub</button></form>
<p class=more>On GitHub, choose Create GitHub App. You can keep the name it suggests.</p>`, 200, step.cookie);
  }
  return page(`<h1>${escape(step.say)}</h1>${step.more ? `<p>${escape(step.more)}</p>` : ""}${step.again ? `<p><a class=button href="${escape(step.again)}">Try again</a></p>` : ""}`, step.ok || step.again ? 200 : 400, step.cookie);
}

/** The home's side of a page: the step its address stands for. */
export function gitHubStep(github: GitHubApp, name: string, query: Record<string, string>, cookie?: string): Promise<GitHubStep> {
  switch (name) {
    case "start": return github.start(query.ticket, cookie);
    case "created": return github.created(query.code, query.state, cookie);
    case "callback": return github.callback(query, cookie);
    default: return github.installed(query.state, cookie, query.setup_action === "request");
  }
}

/** Answers /v1/github/*, or 404. Only reached while GITHUB_APP is on. */
export async function gitHubRoute(request: Request, home: () => GitHubHome): Promise<Response> {
  const url = new URL(request.url);
  const notFound = () => new Response("Not found\n", { status: 404 });
  if (url.pathname === "/v1/github/events") {
    if (request.method !== "POST") return notFound();
    const headers = { event: request.headers.get("x-github-event"), delivery: request.headers.get("x-github-delivery"), signature: request.headers.get("x-hub-signature-256") };
    if (!headers.event || !headers.delivery || !headers.signature) return new Response(null, { status: 400 });
    if (Number(request.headers.get("content-length") ?? 0) > EVENT_BYTES) return new Response(null, { status: 413 });
    const body = await request.text();
    if (body.length > EVENT_BYTES) return new Response(null, { status: 413 });
    return new Response(null, { status: await home().githubEvent(headers, body) });
  }
  const name = Object.hasOwn(PATHS, url.pathname) ? PATHS[url.pathname] : undefined;
  if (!name || request.method !== "GET") return notFound();
  const cookie = (request.headers.get("cookie") ?? "").split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const query = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, value.slice(0, 500)]));
  try {
    return rendered(await home().githubPage(name, query, cookie && VALUE.test(cookie) ? cookie : undefined));
  } catch (error) {
    console.error(JSON.stringify({ event: "github_page_failed", page: name, error: error instanceof Error ? error.name : "error" }));
    return page("<h1>Something went wrong.</h1><p>Nothing changed. Go back to Remy and choose Connect GitHub again.</p>", 500);
  }
}
