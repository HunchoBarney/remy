import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

type Turn = { cmd: string; [option: string]: unknown } | string;

/**
 * Stands in for OpenAI's Responses API, so the real Codex runs with no account. It answers each request with the next
 * turn of the script named in the prompt ("script: name"): a command to run, or closing text.
 */
export class Model {
  /** What Codex reported for each command, by script. */
  readonly outputs = new Map<string, string[]>();
  /** Everything Codex sent, to check nothing private is in it. */
  sent = "";
  delayMs = 0;
  /** Answers this HTTP status instead. */
  refuse = 0;
  /** Refuses a call without this key. */
  key = "";
  private readonly scripts: Record<string, Turn[]>;
  private server: Server | undefined;
  private count = 0;

  constructor(scripts: Record<string, Turn[]>) { this.scripts = scripts; }

  async listen(port = 0, host = "127.0.0.1"): Promise<this> {
    this.server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (request.method !== "POST" || !request.url!.endsWith("/responses")) return void response.writeHead(404).end();
      if (this.key && request.headers.authorization !== `Bearer ${this.key}`) return void response.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"Wrong key.","type":"invalid_request_error"}}');
      if (this.refuse) return void response.writeHead(this.refuse, { "content-type": "application/json" }).end('{"error":{"message":"The model said no.","type":"invalid_request_error"}}');
      this.sent += body;
      const input: Record<string, any>[] = JSON.parse(body).input;
      const name = /script: ([\w-]+)/.exec(JSON.stringify(input.filter((item) => item.role === "user")))?.[1] ?? "";
      const results = input.filter((item) => item.type === "function_call_output").map((item) => String(item.output));
      this.outputs.set(name, results);
      const turn = this.scripts[name]?.[results.length] ?? "Done";
      await sleep(this.delayMs);
      const id = `resp_${++this.count}`;
      const item = typeof turn === "string"
        ? { type: "message", role: "assistant", id: `msg_${this.count}`, content: [{ type: "output_text", text: turn }] }
        : { type: "function_call", name: "exec_command", arguments: JSON.stringify(turn), call_id: `call_${this.count}` };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
    this.server.listen(port, host);
    await once(this.server, "listening");
    return this;
  }

  get port(): number { return (this.server!.address() as AddressInfo).port; }
  close(): void { this.server?.closeAllConnections(); this.server?.close(); }

  /** Codex settings that send it here. */
  config(host = "127.0.0.1"): string[] {
    return ['model_provider="stand_in"', `model_providers.stand_in={name="stand-in",base_url="http://${host}:${this.port}/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}`];
  }
}
