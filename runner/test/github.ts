import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Grant } from "../src/gateway.ts";
import { env } from "./harness.ts";

/**
 * Stands in for GitHub and for the broker that mints its tokens. Git's own http-backend serves the repositories in
 * `root`, and only to a live token for that repository.
 */
export class GitHub {
  private readonly root: string;
  private readonly tokens = new Map<string, { repo: string; expiresAt: number }>();
  private server: Server | undefined;
  /** What the Brain started, as the broker knows it. */
  readonly runs = new Map<string, Pick<Grant, "repo" | "branch" | "access">>();
  lifeMs = 3_600_000;
  minted = 0;
  down = false;
  readonly refused: string[] = [];

  constructor(root: string) { this.root = root; }

  grant = async (runId: string): Promise<Grant | undefined> => {
    if (this.down) throw new Error("The broker is away.");
    const run = this.runs.get(runId);
    if (!run) return undefined;
    const token = `ghs_standin${++this.minted}`;
    const expiresAt = Date.now() + this.lifeMs;
    this.tokens.set(token, { repo: run.repo.toLowerCase(), expiresAt });
    return { ...run, token, expiresAt };
  };

  async listen(host = "127.0.0.1"): Promise<this> {
    this.server = createServer((request, response) => {
      const url = new URL(request.url!, "http://github");
      if (url.pathname === "/broker") return void this.broker(request, response);
      const token = Buffer.from(request.headers.authorization?.replace("Basic ", "") ?? "", "base64").toString().replace("x-access-token:", "");
      const known = this.tokens.get(token);
      const repo = /^\/([^/]+\/[^/]+)\.git\//.exec(url.pathname)?.[1]?.toLowerCase();
      if (!known || known.expiresAt < Date.now() || known.repo !== repo) {
        this.refused.push(`${request.method} ${url.pathname}`);
        return void response.writeHead(401, { "www-authenticate": "Basic" }).end();
      }
      const child = spawn("git", ["-c", "http.receivepack=true", "http-backend"], {
        stdio: ["pipe", "pipe", "inherit"],
        env: {
          ...env, GIT_PROJECT_ROOT: this.root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "app", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method!, CONTENT_TYPE: request.headers["content-type"] ?? "",
          ...(request.headers["content-encoding"] && { HTTP_CONTENT_ENCODING: String(request.headers["content-encoding"]) }),
          ...(request.headers["git-protocol"] && { GIT_PROTOCOL: String(request.headers["git-protocol"]) }),
        },
      });
      child.stdin.on("error", () => {});
      request.pipe(child.stdin);
      let text = Buffer.alloc(0);
      let started = false;
      child.stdout.on("data", (chunk: Buffer) => {
        if (started) return void response.write(chunk);
        text = Buffer.concat([text, chunk]);
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) return;
        started = true;
        const headers = Object.fromEntries(text.toString("latin1", 0, end).split("\r\n").map((line) => line.split(/: ?(.*)/s).slice(0, 2) as [string, string]));
        response.writeHead(Number(headers.Status?.slice(0, 3) ?? 200), headers);
        response.write(text.subarray(end + 4));
      });
      child.on("close", () => response.end());
    });
    this.server.listen(0, host);
    await once(this.server, "listening");
    return this;
  }
  /** The broker over HTTP, for a gateway in another container. */
  private async broker(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.headers.authorization !== "Bearer broker-secret") return void response.writeHead(401).end();
    const asked = JSON.parse(body);
    if (this.down) return void response.writeHead(503).end("The broker is away.");
    if (asked.model) return void response.end("sk-standin");
    const grant = await this.grant(asked.grant).catch(() => null);
    if (grant === null) response.writeHead(503).end();
    else if (!grant) response.writeHead(404).end();
    else response.end(JSON.stringify(grant));
  }

  get port(): number { return (this.server!.address() as AddressInfo).port; }
  close(): void { this.server?.closeAllConnections(); this.server?.close(); }
}
