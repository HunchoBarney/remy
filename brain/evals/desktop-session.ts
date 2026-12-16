import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { laboratory } from "../test/live-session-fixture.ts";

const script = fileURLToPath(new URL("../../nodes/mac/evals/replay-desktop.py", import.meta.url));
const frames = new Set(["ready", "features", "request.receipt", "call", "cancel", "reply", "status", "run.stopped", "ended"]);
type Packet = Record<string, any>;

export async function desktopSession(provider: Parameters<typeof laboratory>[0], deadline = 60_000) {
  assert.equal(process.platform, "darwin");
  assert.ok(Number.isInteger(deadline) && deadline > 0 && deadline <= 300_000);
  const lab = laboratory(provider);
  const origin = await lab.connect();
  const app = spawn("/usr/bin/python3", ["-I", "-B", script], {
    stdio: ["pipe", "pipe", "inherit"], env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
  });
  const ended = once(app, "close");
  const reader = createInterface({ input: app.stdout });
  const send = (frame: Packet) => {
    if (app.stdin.writable) app.stdin.write(JSON.stringify(frame) + "\n");
  };
  const timeout = setTimeout(() => app.stdin.end(), deadline);
  origin.outgoing = (frame) => {
    if (!frames.has(frame.type)) return;
    if (frame.type === "features") frame = { ...frame, types: frame.types.filter((name: string) => name !== "scan.connect") };
    send({ type: "brain", frame });
  };
  async function* events(): AsyncGenerator<Packet> {
    for await (const line of reader) {
      const event = JSON.parse(line);
      if (event.type === "boot") {
        assert.equal(event.protocol, "remy-desktop-replay-v1");
        await origin.receive(event.hello);
      } else if (event.type === "wire") await origin.receive(event.frame);
      yield event;
    }
  }
  async function close() {
    clearTimeout(timeout);
    origin.close();
    await lab.home.webSocketClose(origin as never);
    app.stdin.end();
    const [code] = await ended;
    assert.equal(code, 0, "Mac fixture refused the build, input or sandbox");
    await lab.drain();
  }
  return { send, events: events(), close, lab, origin };
}
