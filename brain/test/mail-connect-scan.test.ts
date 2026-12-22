import assert from "node:assert/strict";
import test from "node:test";
import { countByType, MailConnectScan, scanType, type MailScanFrame } from "../src/mail-connect-scan.ts";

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

test("a running scan says how much it has read, and nothing after it settles", async () => {
  const scan = new MailConnectScan(store());
  const frames: MailScanFrame[] = [];
  let late = (_read: number) => {};
  const { work } = scan.start("gmail", 1, async (_signal, _cancel, progress) => {
    late = progress;
    for (const read of [50, 50, 120, 90]) progress(read);
    assert.equal((await scan.status())?.read, 120);
    return { read: 118, found: 1, incomplete: false };
  }, (frame) => frames.push(frame));
  await work;
  late(500);
  assert.deepEqual(frames.map(({ state, read }) => [state, read]), [["running", 0], ["running", 50], ["running", 120], ["done", 118]]);
});

test("a scan distinguishes a partial result, a first-read failure, and an empty successful mailbox", async () => {
  const scan = new MailConnectScan(store());
  const run = async (read: number, incomplete: boolean, capped = false) => {
    await scan.start("outlook", 1, async () => ({ read, found: 0, incomplete, capped }), () => {}).work;
    return scan.status();
  };
  assert.equal((await run(3, true))?.state, "partial");
  assert.equal((await run(3, true))?.retry, true);
  const capped = await run(2_000, true, true);
  assert.deepEqual([capped?.state, capped?.retry], ["partial", undefined], "reading again would find no more");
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

test("Gmail and Calendar keep independent progress, retry IDs, and deadlines", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const scan = new MailConnectScan(store());
  const started = Promise.withResolvers<void>();
  const never = scan.start("gmail", 100, async () => {
    started.resolve();
    return new Promise(() => {});
  }, () => {});
  await started.promise;
  t.mock.timers.tick(1);
  const calendar = scan.start("googlecalendar", 101, async () => ({ read: 12, found: 1, incomplete: false }), () => {});
  await calendar.work;
  assert.equal(calendar.frame.window_days, 30);
  assert.equal((await scan.status())?.scan, calendar.frame.scan);
  assert.equal((await scan.status(undefined, (source) => source === "gmail"))?.scan, never.frame.scan);
  assert.equal((await scan.status(never.frame.scan))?.state, "running");
  assert.equal(never.frame.deadline_at - never.frame.started_at, 60_000);
  t.mock.timers.tick(59_999);
  await never.work;
  const expired = await scan.status(never.frame.scan);
  assert.equal(expired?.state, "failed");
  assert.equal(expired.retry, true);
  assert.equal(expired.first_offer_at, undefined);
  assert.equal((await scan.status(calendar.frame.scan))?.state, "done");
});

test("disconnect can stop the terminal push while the outcome is being saved", async () => {
  const storage = store();
  const saved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const put = storage.put.bind(storage);
  storage.put = (async (key: string, frame: MailScanFrame) => {
    if (frame.state !== "running") {
      saved.resolve();
      await release.promise;
    }
    await put(key, frame);
  }) as typeof storage.put;
  const scan = new MailConnectScan(storage);
  const states: string[] = [];
  scan.start("gmail", 100, async () => ({ read: 1, found: 1, incomplete: false }), ({ state }) => states.push(state));
  await saved.promise;
  const clearing = scan.clear("gmail");
  release.resolve();
  await clearing;
  assert.deepEqual(states, ["running"]);
  assert.equal(await scan.status(), undefined);
});

test("KAR-544: an old clear cannot erase a new sibling scan started during cancellation", async () => {
  const storage = store();
  const scan = new MailConnectScan(storage);
  const finish = Promise.withResolvers<void>();
  const clearing = scan.clear("gmail");
  const sibling = scan.start("gmail", 101, async () => {
    await finish.promise;
    return { read: 1, found: 0, incomplete: false };
  }, () => {}, "next", "opaque-key");
  await clearing;
  const restored = await new MailConnectScan(storage).status();
  finish.resolve();
  await sibling.work;
  assert.equal(restored?.scan, sibling.frame.scan);
  assert.equal(restored?.connection_key, "opaque-key");
});

test("retry requires the stored generation and cannot claim a completed retry twice", async () => {
  const storage = store();
  const scan = new MailConnectScan(storage);
  const failedRead = async () => ({ read: 0, found: 0, incomplete: true });
  const failed = scan.start("gmail", 100, failedRead, () => {}, "generation-A");
  await failed.work;
  const oldId = failed.frame.scan;
  assert.doesNotMatch(JSON.stringify(await scan.status()), /generation-A/);
  assert.equal(await scan.retry("gmail", oldId, "generation-B", () => assert.fail("wrong generation retried")), undefined);
  const delayed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const get = storage.get.bind(storage);
  let holdOnce = true;
  storage.get = (async (key: string) => {
    const value = await get(key);
    if (holdOnce) {
      holdOnce = false;
      delayed.resolve();
      await release.promise;
    }
    return value;
  }) as typeof storage.get;
  const stale = scan.retry("gmail", oldId, "generation-A", () => assert.fail("stale claim retried"));
  await delayed.promise;
  let work: Promise<void> | undefined;
  const fresh = await scan.retry("gmail", oldId, "generation-A", () => {
    const next = scan.start("gmail", 100, failedRead, () => {}, "generation-A");
    work = next.work;
    return next.frame;
  });
  assert.ok(fresh && fresh.scan !== oldId);
  await work;
  release.resolve();
  assert.equal(await stale, undefined);
});

test("a settled scan counts its offers by picker type, and only types it found", async () => {
  assert.equal(scanType("calendar.connect"), "invite");
  assert.equal(scanType("gmail.reply"), "reply");
  assert.equal(scanType("gmail.travel"), "travel");
  assert.equal(scanType("gmail.event"), "event");
  assert.equal(scanType("gmail.next"), undefined);
  assert.equal(scanType("followup.deadlines"), undefined);
  const foundBy = countByType(["gmail.travel", "gmail.travel", "calendar.connect", "gmail.next"]);
  assert.deepEqual(foundBy, { travel: 2, invite: 1 });
  const scan = new MailConnectScan(store(), () => 50);
  const frames: MailScanFrame[] = [];
  await scan.start("gmail", 40, async () => ({ read: 20, found: 4, foundBy, incomplete: false }), (frame) => frames.push(frame)).work;
  assert.equal(frames[0].found_by, undefined);
  assert.deepEqual(frames[1].found_by, { travel: 2, invite: 1 });
  assert.deepEqual((await scan.status())?.found_by, { travel: 2, invite: 1 });
  const empty = new MailConnectScan(store());
  const none: MailScanFrame[] = [];
  await empty.start("gmail", 1, async () => ({ read: 9, found: 0, foundBy: {}, incomplete: false }), (frame) => none.push(frame)).work;
  assert.equal("found_by" in none[1], false);
});
