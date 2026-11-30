import assert from "node:assert/strict";
import test from "node:test";
import { MailConnectScan, type MailScanFrame } from "../src/mail-connect-scan.ts";

const store = () => {
  const records = new Map<string, MailScanFrame>();
  return {
    get: async (key: string) => records.get(key),
    put: async (key: string, value: MailScanFrame) => { records.set(key, value); },
    delete: async (key: string) => records.delete(key),
  } as Pick<DurableObjectStorage, "get" | "put" | "delete">;
};

test("a connect scan joins duplicates, publishes useful counts, and remains queryable after reconnect", async () => {
  let now = 100;
  const storage = store();
  const scan = new MailConnectScan(storage, () => now);
  const frames: MailScanFrame[] = [];
  const emit = (frame: MailScanFrame) => frames.push(frame);
  const first = scan.start("outlook", 95, async () => {
    now = 120;
    return { read: 14, found: 3, incomplete: false };
  }, emit);
  const joined = scan.start("outlook", 96, async () => { throw new Error("must coalesce"); }, emit);
  assert.equal(joined, first);
  assert.deepEqual(await scan.status(), first.frame);
  await first.work;
  assert.deepEqual(frames.map((frame) => frame.state), ["running", "done"]);
  assert.deepEqual(await new MailConnectScan(storage).status(), { ...first.frame, state: "done", read: 14, found: 3, first_offer_at: 120 });
  assert.equal(frames[1].connected_at, 95);
});

test("a scan distinguishes a partial result, a first-read failure, and an empty successful mailbox", async () => {
  const scan = new MailConnectScan(store());
  const run = async (read: number, incomplete: boolean) => {
    await scan.start("outlook", 1, async () => ({ read, found: 0, incomplete }), () => {}).work;
    return scan.status();
  };
  assert.equal((await run(3, true))?.state, "partial");
  const failed = await run(0, true);
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.retry, true);
  const empty = await run(0, false);
  assert.equal(empty?.state, "done");
  assert.equal(empty?.retry, undefined);
});

test("an interrupted running scan is retryable instead of spinning after a worker restart", async () => {
  const storage = store();
  const scan = new MailConnectScan(storage);
  const frame = scan.start("outlook", 1, async () => {
    assert.equal((await new MailConnectScan(storage).status())?.state, "failed");
    return { read: 0, found: 0, incomplete: false };
  }, () => {});
  await frame.work;
  assert.equal((await scan.status())?.state, "done");
});

test("cancel stops the active scan and leaves deletion to the caller", async () => {
  const storage = store();
  const scan = new MailConnectScan(storage);
  const frames: MailScanFrame[] = [];
  let signal: AbortSignal | undefined;
  const started = Promise.withResolvers<void>();
  const running = scan.start("outlook", 1, async (active) => {
    signal = active;
    started.resolve();
    return new Promise(() => {});
  }, (frame) => frames.push(frame));
  await started.promise;
  await scan.cancel();
  assert.equal(signal?.aborted, true);
  assert.deepEqual(frames.map((frame) => frame.state), ["running"]);
  assert.deepEqual(await storage.get("mailConnectScan"), running.frame);
  await scan.clear();
  assert.equal(await scan.status(), undefined);
});
