import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isBranch } from "./protocol.ts";

/** What one run may do with Git, and a credential for it that ends soon. */
export interface Grant { repo: string; branch: string; access: "read" | "write"; token: string; expiresAt: number }

export interface GatewayOptions {
  /** What the runner shows to use Git here. The runs in its sandbox don't have it. */
  key: string;
  /** Asks the Brain, which knows what it started, or says why not. `refused` when GitHub turned the last token down. */
  grant: (runId: string, refused: boolean) => Promise<Grant | string>;
  /** Where the repositories are: `https://github.com`. */
  git: string;
  /** Hosts a sandbox may open a connection to. `*.` in front covers every name below it. */
  allow: { host: string; port: number; private?: boolean }[];
  /** An API account's model endpoint, with a key the sandbox never sees. Not for a subscription sign-in. */
  model?: { url: string; key: () => Promise<string> };
  log?: (entry: Record<string, unknown>) => void;
}

const REFRESH_MS = 5 * 60_000;
const ZERO = /^0+$/;

/** Addresses no allowed name may lead to: this machine, private networks and cloud metadata. */
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

export function isPrivate(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return isPrivate(mapped);
  const family = isIP(address);
  // An IPv4 address hidden in an IPv6 one in any other spelling counts as private too.
  return family === 0 || PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4") || (family === 6 && /^::ffff:/i.test(address));
}

/**
 * The only way out of a sandbox, and it runs outside it. It holds the credentials: Git requests get the run's
 * short-lived token here, and only for the run's own repository and branch. Git is for the runner alone, which fetches
 * and pushes for its runs. Everything else is a list of hosts.
 */
export class Gateway {
  readonly server: Server;
  private readonly options: GatewayOptions;
  private readonly grants = new Map<string, Grant>();
  /** Runs whose token GitHub turned down where the request could not be sent again. */
  private readonly turnedDown = new Set<string>();

  constructor(options: GatewayOptions) {
    this.options = options;
    this.server = createServer((request, response) => {
      void this.serve(request, response).catch((error: Error) => {
        this.note({ event: "failed", path: request.url?.split("?")[0], error: error.message });
        if (response.headersSent) return void response.destroy();
        response.writeHead(502, { "content-type": "text/plain" }).end("The gateway couldn't do that.\n");
      });
    });
    this.server.on("connect", (request, socket, head) => void this.tunnel(request, socket, head));
  }

  private note(entry: Record<string, unknown>): void { this.options.log?.({ at: Date.now(), ...entry }); }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://gateway");
    if (request.url?.startsWith("/git/")) {
      if (same(request.headers.authorization, `Bearer ${this.options.key}`)) return this.git(request, response, url);
      this.note({ event: "refused", path: url.pathname, why: "not the runner" });
      return refuse(response, 403, "Only the runner can use Git here.");
    }
    if (request.url?.startsWith("/model/") && this.options.model) {
      const path = url.pathname.slice("/model".length);
      if (!["/responses", "/models"].includes(path)) return refuse(response, 403, "Only model calls go through here.");
      return forward(request, response, new URL(this.options.model.url + path), `Bearer ${await this.options.model.key()}`);
    }
    this.note({ event: "refused", method: request.method, host: url.host });
    refuse(response, 403, "Not allowed from this sandbox.");
  }

  // Git over HTTP

  private async git(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const [, , runId = "", owner = "", name = "", ...rest] = url.pathname.split("/");
    const repo = `${owner}/${name.replace(/\.git$/, "")}`;
    const action = rest.join("/");
    const service = action === "info/refs" ? url.searchParams.get("service") : action;
    if (service !== "git-upload-pack" && service !== "git-receive-pack") return refuse(response, 403, "Not a Git request.");
    const writes = service === "git-receive-pack";
    const grant = await this.grant(runId, writes);
    const no = typeof grant === "string" ? grant
      : grant.repo.toLowerCase() !== repo.toLowerCase() || (writes && grant.access !== "write") ? "This run has no access to that." : undefined;
    if (typeof grant === "string" || no) {
      this.note({ event: "refused", run: runId, repo, service, why: no });
      return refuse(response, 403, no!);
    }
    let head: Buffer | undefined;
    if (action === "git-receive-pack") {
      const read = await updates(request);
      const wrong = read && read.refs.find((update) => update.ref !== `refs/heads/${grant.branch}` || ZERO.test(update.next));
      if (!read || !read.refs.length || wrong || !isBranch(grant.branch)) {
        this.note({ event: "refused", run: runId, repo, ref: wrong ? wrong.ref : "unreadable" });
        return refuse(response, 403, `This run may only push to ${grant.branch}.`);
      }
      head = read.head;
    }
    const target = new URL(`${this.options.git}/${grant.repo}.git/${action}${action === "info/refs" ? `?service=${service}` : ""}`);
    const basic = ({ token }: Grant) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    // GitHub can end a token early. The first request of every fetch and push finds out, and has no body to send again.
    await forward(request, response, target, basic(grant), head, async () => {
      if (action !== "info/refs") this.turnedDown.add(runId);
      const next = action === "info/refs" ? await this.grant(runId, writes, true) : "";
      return typeof next === "string" ? undefined : basic(next);
    });
  }

  /** The run's grant, or why it has none. A push always asks again, so a run the Brain has ended can't write. */
  private async grant(runId: string, writes: boolean, refused = this.turnedDown.has(runId)): Promise<Grant | string> {
    this.turnedDown.delete(runId);
    const known = this.grants.get(runId);
    if (!writes && !refused && known && known.expiresAt - Date.now() > REFRESH_MS) return known;
    const grant = await this.options.grant(runId, refused);
    if (typeof grant !== "string") this.grants.set(runId, grant);
    else this.grants.delete(runId);
    return grant;
  }

  // Everything else

  private async tunnel(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on("error", () => {});
    const at = /^\[?([^\]]+)\]?:(\d+)$/.exec(request.url ?? "");
    const host = at?.[1]?.toLowerCase().replace(/\.$/, "") ?? "";
    const port = Number(at?.[2]);
    const rule = this.options.allow.find((allowed) => allowed.port === port
      && (allowed.host.startsWith("*.") ? host.endsWith(allowed.host.slice(1)) : host === allowed.host));
    const no = (why: string) => {
      this.note({ event: "refused", host, port, why });
      client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
    };
    if (!rule) return no("not on the list");
    let address: string;
    try { ({ address } = await lookup(host)); } catch { return no("no such host"); }
    if (!rule.private && isPrivate(address)) return no("private address");
    // The address just checked is the one dialled, so a name can't change in between.
    const upstream: Socket = connect({ host: address, port });
    upstream.setTimeout(20_000, () => upstream.destroy());
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.end());
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  }
}

function same(given: string | undefined, wanted: string): boolean {
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(given ?? ""), digest(wanted));
}

function refuse(response: ServerResponse, status: number, why: string): void {
  response.writeHead(status, { "content-type": "text/plain", connection: "close" }).end(`${why}\n`);
}

const PASSED = ["accept", "accept-encoding", "content-type", "content-encoding", "git-protocol", "user-agent", "openai-beta"];

/** Sends the request on with our credential in place of any it came with. Redirects are not followed. `renew` may give another credential for one that was turned down. */
async function forward(request: IncomingMessage, response: ServerResponse, url: URL, authorization: string, head?: Buffer, renew?: () => Promise<string | undefined>): Promise<void> {
  const headers = Object.fromEntries(PASSED.flatMap((name) => (request.headers[name] === undefined ? [] : [[name, request.headers[name]]])));
  await new Promise<void>((resolve, reject) => {
    const upstream = (url.protocol === "http:" ? httpRequest : httpsRequest)(url, { method: request.method, headers: { ...headers, authorization } }, (answer) => {
      const status = answer.statusCode ?? 502;
      if (status === 401 && renew) {
        answer.resume();
        return void renew().then((next) => (next ? forward(request, response, url, next, head, async () => undefined) : refuse(response, 403, "GitHub turned Remy's access down."))).then(resolve, reject);
      }
      if (status >= 300 && status < 400) {
        answer.resume();
        refuse(response, 502, "The host moved.");
        return resolve();
      }
      const kept = Object.entries(answer.headers).filter(([name]) => ["content-type", "content-encoding", "cache-control", "retry-after"].includes(name));
      response.writeHead(status, Object.fromEntries(kept));
      answer.pipe(response);
      answer.on("end", resolve);
      answer.on("error", reject);
    });
    upstream.setTimeout(10 * 60_000, () => upstream.destroy(new Error("No answer for ten minutes.")));
    upstream.on("error", reject);
    response.on("close", () => { if (!response.writableFinished) upstream.destroy(); });
    if (request.method === "GET") return void upstream.end();
    if (head) upstream.write(head);
    request.pipe(upstream);
  });
}

/**
 * Reads the list of branch updates at the start of a push, up to its flush packet, and returns it with everything
 * read so far. Undefined if it isn't a plain list: compressed, signed, or not Git's format.
 */
async function updates(request: IncomingMessage): Promise<{ refs: { ref: string; next: string }[]; head: Buffer } | undefined> {
  if (request.headers["content-encoding"]) return undefined;
  let head = Buffer.alloc(0);
  let at = 0;
  const refs: { ref: string; next: string }[] = [];
  const more = async () => {
    if (head.length > 256 * 1024) return false;
    let chunk = request.read() as Buffer | null;
    while (chunk === null) {
      if (request.readableEnded) return false;
      await new Promise<void>((done) => {
        const go = () => { request.off("readable", go).off("end", go).off("close", go); done(); };
        request.once("readable", go).once("end", go).once("close", go);
      });
      if (request.destroyed) return false;
      chunk = request.read() as Buffer | null;
    }
    head = Buffer.concat([head, chunk]);
    return true;
  };
  for (;;) {
    while (head.length < at + 4) if (!(await more())) return undefined;
    const size = head.toString("latin1", at, at + 4);
    if (size === "0000") return { refs, head };
    const length = /^[0-9a-f]{4}$/.test(size) ? parseInt(size, 16) : 0;
    if (length <= 4) return undefined;
    while (head.length < at + length) if (!(await more())) return undefined;
    const line = head.toString("utf8", at + 4, at + length).split("\0")[0]!.replace(/\n$/, "");
    at += length;
    if (/^shallow [0-9a-f]{40,64}$/.test(line)) continue;
    const update = /^[0-9a-f]{40,64} ([0-9a-f]{40,64}) (\S+)$/.exec(line);
    if (!update) return undefined;
    refs.push({ next: update[1]!, ref: update[2]! });
  }
}
