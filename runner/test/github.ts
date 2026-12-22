import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Grant } from "../src/gateway.ts";
import { env } from "./harness.ts";

/**
 * Stands in for GitHub, and for the Brain giving out its tokens. Git's own http-backend serves the repositories in
 * `root`, and only to a live token for that repository.
 */
export class GitHub {
  private readonly root: string;
  private readonly tokens = new Map<string, { repo: string; expiresAt: number }>();
  private server: Server | undefined;
  /** What the Brain started. */
  readonly runs = new Map<string, Pick<Grant, "repo" | "branch" | "access">>();
  lifeMs = 3_600_000;
  minted = 0;
  down = false;
  readonly refused: string[] = [];

  constructor(root: string) { this.root = root; }

  /** Ends every token before its time. */
  forget(): void { this.tokens.clear(); }

  grant = async (runId: string): Promise<Grant | string> => {
    if (this.down) throw new Error("The Brain is away.");
    const run = this.runs.get(runId);
    if (!run) return "Remy isn't running that.";
    const token = `ghs_standin${++this.minted}`;
    const expiresAt = Date.now() + this.lifeMs;
    this.tokens.set(token, { repo: run.repo.toLowerCase(), expiresAt });
    return { ...run, token, expiresAt };
  };

  async listen(host = "127.0.0.1"): Promise<this> {
    this.server = createServer((request, response) => {
      const url = new URL(request.url!, "http://github");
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
  get port(): number { return (this.server!.address() as AddressInfo).port; }
  close(): void { this.server?.closeAllConnections(); this.server?.close(); }
}
