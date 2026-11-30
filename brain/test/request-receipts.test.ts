import assert from "node:assert/strict";
import { test } from "node:test";
import { isReceiptRun, RequestReceipts, validReceiptID } from "../src/request-receipts.ts";
import { memorySql } from "./sqlite.ts";

const install = "a".repeat(64);
const other = "b".repeat(64);
const id = (n: number) => "abcdef00-0000-4000-8000-" + n.toString(16).padStart(12, "0");
const now = 1000;
const day = 24 * 60 * 60_000;
const inactive = () => false;
const active = () => true;

function submit(receipts: RequestReceipts, install: string, generation: number, request: string, at = now): string {
  assert.deepEqual(receipts.reserve(install, generation, request, at), { state: "reserved" });
  const run = receipts.submit(install, generation, request, at);
  assert.ok(run && isReceiptRun(run));
  return run;
}

test("request receipts are isolated by install and Home, even for the same client UUID", () => {
  const receipts = new RequestReceipts(memorySql());
  const home = new RequestReceipts(memorySql());
  const first = receipts.open(install);
  const second = receipts.open(other);
  const elsewhere = home.open(install);
  const request = id(1);
  const run = submit(receipts, install, first, request);

  assert.equal(receipts.has(other, request, now), false);
  assert.deepEqual(receipts.status(other, second, request, active, now), { state: "unknown" });
  assert.equal(receipts.stopRequest(other, second, request, now), null);
  assert.deepEqual(home.status(install, elsewhere, request, active, now), { state: "unknown" });
  assert.equal(home.dispatch(run, now), false);
  assert.notEqual(submit(receipts, other, second, request), run);
  assert.notEqual(submit(home, install, elsewhere, request), run);
  assert.deepEqual(receipts.status(install, first, request, active, now), { state: "accepted", run });
});

test("a replacement fences the old socket durably and may reclaim only an unsubmitted reservation", () => {
  const sql = memorySql();
  const receipts = new RequestReceipts(sql);
  const first = receipts.open(install);
  const request = id(1);
  const accepted = id(2);
  const run = submit(receipts, install, first, accepted);
  assert.deepEqual(receipts.reserve(install, first, request, now), { state: "reserved" });
  assert.deepEqual(receipts.status(install, first, request, inactive, now), { state: "reserved" });

  const successor = new RequestReceipts(sql);
  const second = successor.open(install);
  assert.equal(second, first + 1);
  receipts.close(install, first);
  assert.equal(successor.current(install, first), false);
  assert.equal(successor.current(install, second), true);
  assert.equal(receipts.submit(install, first, request, now), null);
  assert.deepEqual(receipts.reserve(install, first, id(3), now), { state: "unknown" });
  assert.deepEqual(receipts.status(install, first, accepted, active, now), { state: "unknown" });
  assert.equal(receipts.stopRequest(install, first, accepted, now), null);
  assert.deepEqual(successor.status(install, second, request, inactive, now), { state: "unsent" });
  assert.equal(successor.submit(install, second, request, now), null);
  assert.notEqual(submit(successor, install, second, request), run);
  assert.equal(successor.submit(install, second, accepted, now), null);
  assert.deepEqual(successor.status(install, second, accepted, active, now), { state: "accepted", run });
});

test("closing the current admission fences submission until a new generation reserves again", () => {
  const sql = memorySql();
  const receipts = new RequestReceipts(sql);
  const first = receipts.open(install);
  const request = id(1);
  assert.deepEqual(receipts.reserve(install, first, request, now), { state: "reserved" });
  receipts.close(install, first);
  const restarted = new RequestReceipts(sql);
  assert.equal(restarted.current(install, first), false);
  assert.equal(restarted.submit(install, first, request, now), null);
  const second = restarted.open(install);
  assert.equal(second, first + 1);
  assert.deepEqual(restarted.status(install, second, request, inactive, now), { state: "unsent" });
  submit(restarted, install, second, request);
});

test("a committed submission is unknown without live work after restart and never submits again", () => {
  const sql = memorySql();
  const receipts = new RequestReceipts(sql);
  const first = receipts.open(install);
  const request = id(1);
  const run = submit(receipts, install, first, request.toUpperCase());
  assert.equal(receipts.submit(install, first, request, now), null);
  assert.deepEqual(receipts.status(install, first, request, (candidate) => candidate === run, now), { state: "accepted", run });

  const restarted = new RequestReceipts(sql);
  const second = restarted.open(install);
  assert.deepEqual(restarted.status(install, second, request, inactive, now), { state: "unknown", run });
  assert.deepEqual(restarted.reserve(install, second, request, now), { state: "unknown", run });
  assert.equal(restarted.submit(install, second, request, now), null);
});

test("Stop before submission is terminal with no reply; Stop before dispatch is completed/stopped", () => {
  const receipts = new RequestReceipts(memorySql());
  const generation = receipts.open(install);
  const reserved = id(1);
  const accepted = id(2);
  assert.deepEqual(receipts.reserve(install, generation, reserved, now), { state: "reserved" });
  assert.equal(receipts.stopRequest(install, generation, reserved, now), null);
  receipts.acknowledge(install, generation, reserved, now);
  const stopped = { state: "completed", outcome: "stopped", stop_requested: true };
  assert.deepEqual(receipts.reserve(install, generation, reserved, now), stopped);
  assert.equal(receipts.submit(install, generation, reserved, now), null);

  const run = submit(receipts, install, generation, accepted);
  assert.equal(receipts.stopRequest(install, generation, accepted, now), run);
  assert.equal(receipts.stopRequest(install, generation, accepted, now), null);
  assert.equal(receipts.isStopped(run, now), true);
  assert.equal(receipts.dispatch(run, now), false);
  receipts.complete(run, "done", now);
  assert.deepEqual(receipts.status(install, generation, accepted, active, now), { ...stopped, run, reply_available: false, result_acknowledged: false });
  receipts.acknowledge(install, generation, accepted, now);
  assert.deepEqual(receipts.status(install, generation, accepted, active, now), { ...stopped, run, reply_available: false, result_acknowledged: true });
});

test("Stop after dispatch preserves uncertainty and keeps later dispatch and completion fenced", () => {
  const sql = memorySql();
  const receipts = new RequestReceipts(sql);
  const first = receipts.open(install);
  const request = id(1);
  const run = submit(receipts, install, first, request);
  assert.equal(receipts.dispatch(run, now), true);
  assert.equal(receipts.dispatch(run, now), true);
  receipts.stop(run, now);

  const reconnected = new RequestReceipts(sql);
  const second = reconnected.open(install);
  assert.equal(reconnected.stopRequest(install, second, request, now), run);
  assert.equal(reconnected.isStopped(run, now), true);
  assert.equal(reconnected.dispatch(run, now), false);
  reconnected.complete(run, "stopped", now);
  reconnected.acknowledge(install, second, request, now);
  const stopped = { state: "unknown", run, stop_requested: true };
  assert.deepEqual(reconnected.status(install, second, request, active, now), stopped);
  assert.deepEqual(reconnected.reserve(install, second, request, now), stopped);
  assert.equal(reconnected.submit(install, second, request, now), null);
});

test("only the current owning installation can ACK a completed reply, and Stop cannot change it", () => {
  const sql = memorySql();
  const receipts = new RequestReceipts(sql);
  const first = receipts.open(install);
  const foreign = receipts.open(other);
  const request = id(1);
  const run = submit(receipts, install, first, request);
  const second = receipts.open(install);
  receipts.acknowledge(install, second, request, now);
  receipts.complete(run, "error", now);
  receipts.acknowledge(other, foreign, request, now);
  receipts.acknowledge(install, first, request, now);
  const completed = { state: "completed", outcome: "error", run, reply_available: false };
  assert.deepEqual(receipts.status(install, second, request, inactive, now), { ...completed, result_acknowledged: false });
  assert.equal(receipts.dispatch(run, now), false);
  receipts.acknowledge(install, second, request, now);
  receipts.acknowledge(install, second, request, now);
  receipts.complete(run, "done", now);
  receipts.stop(run, now);
  assert.equal(receipts.stopRequest(install, second, request, now), null);
  assert.equal(receipts.isStopped(run, now), false);
  const restarted = new RequestReceipts(sql);
  assert.deepEqual(restarted.status(install, second, request, inactive, now), { ...completed, result_acknowledged: true });
});

test("the per-install cap never evicts a live row and the alarm reports the next expiry", () => {
  const receipts = new RequestReceipts(memorySql());
  const first = receipts.open(install);
  const foreign = receipts.open(other);
  const run = submit(receipts, install, first, id(0));
  for (let n = 1; n < 500; n++) {
    assert.deepEqual(receipts.reserve(install, first, id(n), now + 1), { state: "reserved" });
  }
  assert.deepEqual(receipts.reserve(install, first, id(500), now + 2), { state: "unknown" });
  assert.equal(receipts.has(install, id(500), now + 2), false);
  assert.deepEqual(receipts.reserve(other, foreign, id(1), now + 2), { state: "reserved" });
  const second = receipts.open(install);
  assert.deepEqual(receipts.reserve(install, second, id(1), now + 2), { state: "reserved" });
  assert.deepEqual(receipts.status(install, second, id(0), active, now + day - 1), { state: "accepted", run });
  assert.equal(receipts.prune(now + day - 1), now + day);
  assert.equal(receipts.has(install, id(0), now + day), false);
  assert.equal(receipts.dispatch(run, now + day), false);
  assert.equal(receipts.prune(now + day), now + day + 1);
  const nextRun = submit(receipts, install, second, id(0), now + day);
  assert.notEqual(nextRun, run);
  receipts.complete(run, "done", now + day);
  assert.deepEqual(receipts.status(install, second, id(0), active, now + day), { state: "accepted", run: nextRun });
  assert.equal(receipts.prune(now + day + 1), now + day + 2);
  assert.equal(receipts.has(install, id(1), now + day + 1), false);
  assert.equal(receipts.prune(now + 2 * day), undefined);
});

test("malformed identities, generations, timestamps, and outcomes fail closed", () => {
  const receipts = new RequestReceipts(memorySql());
  const generation = receipts.open(install);
  assert.equal(receipts.open("not a digest"), 0);
  assert.equal(validReceiptID(1), false);
  assert.equal(validReceiptID(id(1) + "\n"), false);
  assert.equal(isReceiptRun(id(1)), false);
  assert.equal(isReceiptRun("rr_non-uuid"), false);
  assert.deepEqual(receipts.reserve(install, generation, "bad-id", now), { state: "unknown" });
  assert.deepEqual(receipts.reserve(install, 0, id(1), now), { state: "unknown" });
  assert.deepEqual(receipts.reserve(install, generation, id(1), NaN), { state: "unknown" });
  assert.equal(receipts.submit(install, generation, id(1), now), null);
  const run = submit(receipts, install, generation, id(1));
  assert.equal(receipts.dispatch("rr_" + id(2), now), false);
  receipts.complete(run, "not-an-outcome" as never, now);
  assert.deepEqual(receipts.status(install, generation, id(1), active, now), { state: "accepted", run });
});
