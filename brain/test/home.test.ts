import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";

/** Workers refuses a WebSocket attachment over 16 KB; his Mac's hello, with its computer tools, is about 62 KB. */
const ATTACHMENT_LIMIT = 16_384;

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

test("a hello bigger than a WebSocket attachment keeps its tools and readies the node", async () => {
  const stored = new Map<string, unknown>();
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
    },
  };
  let attachment: unknown = { home: "owner" };
  const sent: string[] = [];
  const ws = {
    serializeAttachment(value: unknown) {
      const size = new TextEncoder().encode(JSON.stringify(value)).length;
      if (size > ATTACHMENT_LIMIT) throw new Error(`A WebSocket 'attachment' cannot be larger than ${ATTACHMENT_LIMIT} bytes.'attachment' was ${size} bytes.`);
      attachment = structuredClone(value);
    },
    deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(message); },
  };
  const tools = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(1_500), parameters: { type: "object", properties: {} } }));
  assert.ok(JSON.stringify(tools).length > 60_000);

  const home = new Home(ctx as never, {} as never);
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "hello", device: "mac", tools, time_zone: "America/Los_Angeles", screen: true }));

  assert.deepEqual(sent, [JSON.stringify({ type: "ready" })]);
  const link = await (home as unknown as { link(ws: unknown): Promise<{ device: string; tools: unknown[]; screen: boolean }> }).link(ws);
  assert.equal(link.device, "mac");
  assert.equal(link.screen, true);
  assert.deepEqual(link.tools, tools);
  assert.equal((attachment as { home?: string }).home, "owner");
});
