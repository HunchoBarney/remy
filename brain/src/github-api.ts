/**
 * What the Remy GitHub App asks GitHub for, and how the brain speaks to GitHub: the app's manifest, its permissions,
 * one request with a deadline, and the sealing that keeps its secrets unreadable in storage. docs/github-app.md gives
 * the reason for each permission and the GitHub page each flow follows.
 */

import { ComposioError } from "./apps.ts";
import { sha256 } from "./homes.ts";

export const GITHUB_WEB = "https://github.com";
export const GITHUB_API = "https://api.github.com";
/** A request GitHub hasn't answered by now is given up on. */
export const GITHUB_TIMEOUT_MS = 15_000;

export type Permissions = Record<string, string>;
/** The app's own permissions, the most any token from it can hold. */
export const APP_PERMISSIONS: Permissions = {
  metadata: "read", contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "read", actions: "write", workflows: "write",
};
/** What a coding token carries: no workflow files and no re-runs unless the Mac asks with `needs`. */
export const CODING_PERMISSIONS: Permissions = {
  metadata: "read", contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "read", actions: "read",
};
export const NEEDS: Record<string, Permissions> = { workflows: { workflows: "write" }, rerun: { actions: "write" } };
export const APP_EVENTS = ["pull_request", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread", "issue_comment", "check_run", "status"];

/** The app GitHub registers from the owner's click. It's private: only he can sign in to it or install it. */
export function manifest(base: string, name: string) {
  return {
    name,
    url: base,
    description: "Remy, your assistant: reads and codes in the repositories you choose.",
    hook_attributes: { url: `${base}/v1/github/events`, active: true },
    redirect_url: `${base}/v1/github/created`,
    callback_urls: [`${base}/v1/github/callback`],
    setup_url: `${base}/v1/github/installed`,
    setup_on_update: true,
    public: false,
    default_permissions: APP_PERMISSIONS,
    default_events: APP_EVENTS,
  };
}

/**
 * GitHub refused, or didn't answer (408). It is a ComposioError so the feed, Home and an approved action word it, log it
 * and judge an unknown outcome as they do any connected app's failure.
 */
export class GitHubError extends ComposioError {
  /** `retryAfter`: seconds to wait, when GitHub is limiting requests. `lost`: the request may have been acted on. */
  constructor(status: number, path: string, readonly retryAfter?: number, readonly lost = false) {
    super(status, path, "");
    this.message = this.summary;
  }

  override get summary(): string {
    return this.status === 408 ? `GitHub didn't answer ${this.path}` : `GitHub answered ${this.status} to ${this.path}`;
  }

  override get logged(): string {
    return this.summary;
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export interface GitHubReply { status: number; data: unknown; headers: Headers }
/** Asked right before a request leaves: what it must wait for first, or nothing when it may go. Throws when it may not. */
export type Dispatch = () => Promise<unknown> | undefined;
export interface GitHubCall { token?: string; basic?: { id: string; secret: string }; body?: unknown; signal?: AbortSignal; before?: Dispatch; /** The path as it may be logged, when the real one holds a code. */ as?: string }

/** One request to GitHub. A refusal is returned for the caller to read; no answer, a server failure or a rate limit throws. */
export async function githubCall(send: Fetch, timeout: number, now: () => number, method: string, url: string, call: GitHubCall = {}): Promise<GitHubReply> {
  const path = call.as ?? new URL(url).pathname;
  const headers: Record<string, string> = { accept: url.startsWith(GITHUB_API) ? "application/vnd.github+json" : "application/json", "user-agent": "Remy", "x-github-api-version": "2026-03-10" };
  if (call.token) headers.authorization = `Bearer ${call.token}`;
  if (call.basic) headers.authorization = `Basic ${btoa(`${call.basic.id}:${call.basic.secret}`)}`;
  if (call.body !== undefined) headers["content-type"] = "application/json";
  let reply: Response;
  let text: string;
  for (let wait = call.before?.(); wait; wait = call.before?.()) await wait;
  if (call.signal?.aborted) throw new Error("Stopped before the step was sent.");
  const deadline = AbortSignal.timeout(timeout);
  try {
    reply = await send(url, {
      method, headers, redirect: method === "GET" ? "follow" : "manual", signal: call.signal ? AbortSignal.any([call.signal, deadline]) : deadline,
      ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
    });
    text = await reply.text();
  } catch (error) {
    if (call.signal?.aborted) throw error;
    throw new GitHubError(408, path, undefined, true);
  }
  if (reply.status >= 500) throw new GitHubError(reply.status, path, undefined, true);
  const wait = limited(reply, text, now());
  if (wait !== undefined) throw new GitHubError(429, path, wait);
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    if (reply.ok) throw new GitHubError(408, path, undefined, true);
  }
  return { status: reply.status, data, headers: reply.headers };
}

/** Seconds until GitHub takes requests again, or undefined when this isn't a rate limit: GitHub answers one with 403 or 429. */
function limited(reply: Response, text: string, now: number): number | undefined {
  if (reply.status !== 429 && reply.status !== 403) return undefined;
  const after = Number(reply.headers.get("retry-after"));
  if (after > 0) return after;
  if (reply.headers.get("x-ratelimit-remaining") === "0") return Math.max(1, Math.ceil(Number(reply.headers.get("x-ratelimit-reset")) - now / 1000) || 60);
  return reply.status === 429 || /secondary rate limit/i.test(text) ? 60 : undefined;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
/** 32 random bytes as 43 URL-safe characters: a state, a one-time link, a browser cookie or a PKCE verifier. */
export const secret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export const challenge = async (verifier: string) => base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
export const hashed = (value: string) => sha256(`remy-github:${value}`);

/**
 * Seals what GitHub, or another connection, gave the brain with AES-256-GCM under a Worker secret, so a copy of the home's
 * storage alone opens nothing. `name` is bound in, so one sealed value can't stand in for another.
 */
export class Vault {
  private key?: Promise<CryptoKey>;
  /** The key doesn't open what's stored: it was changed, or this is another Worker's. */
  wrong = false;
  /** `info` keeps each connection's key its own, even from the same secret; `setting` is that secret's name. */
  constructor(private readonly material: string | undefined, private readonly info = "remy-github-app-v1", private readonly setting = "GITHUB_APP_KEY") {}

  get ready(): boolean {
    return (this.material?.trim().length ?? 0) >= 32;
  }

  private derived(): Promise<CryptoKey> {
    if (!this.ready) return Promise.reject(new Error(`${this.setting} isn't set`));
    const bytes = new TextEncoder();
    return this.key ??= crypto.subtle.importKey("raw", bytes.encode(this.material!.trim()), "HKDF", false, ["deriveKey"])
      .then((raw) => crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: bytes.encode(this.info) }, raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
  }

  async seal(name: string, value: unknown): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = new TextEncoder();
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bytes.encode(name) }, await this.derived(), bytes.encode(JSON.stringify(value)));
    return `${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
  }

  async open<T>(name: string, sealed: string): Promise<T> {
    const [iv, data] = sealed.split(".").map((part) => Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) }, await this.derived(), data).catch((error) => {
      this.wrong ||= name === "app" || name === "grant";
      throw error;
    });
    return JSON.parse(new TextDecoder().decode(opened)) as T;
  }
}

/** Whether GitHub signed this webhook body with the app's webhook secret (X-Hub-Signature-256), compared in constant time. */
export async function signedByGitHub(webhookSecret: string, signature: string | null, body: string): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "")?.[1];
  if (!hex || !webhookSecret) return false;
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", bytes.encode(webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16)), bytes.encode(body));
}
