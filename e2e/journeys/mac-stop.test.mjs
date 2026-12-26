import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { Mac } from "../lib/mac.mjs"

function makeMac(t) {
  const dir = mkdtempSync(join(tmpdir(), "mac-stop-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return new Mac({ dir })
}

async function openPage(t, mac, id) {
  const request = Object.assign(new EventEmitter(), { method: "GET", url: `/native/events?page=${id}` })
  const page = new ServerResponse(request)
  await mac.serve(request, page)
  t.mock.method(page, "write")
  t.mock.method(page, "end")
  return page
}

test("quitting detaches every page before Code closes, even if the request close event is late", async (t) => {
  const mac = makeMac(t)
  const close = t.mock.fn(() => { mac.emit("code-update", {}); return "closed" })
  mac.code = { documentChanged() {}, close }
  mac.socket = { terminate: t.mock.fn() }
  const pages = [await openPage(t, mac, "one"), await openPage(t, mac, "two")]
  await Promise.all([mac.stop(), mac.stop()])
  await mac.stop()
  await setImmediate()
  assert.equal(mac.pages.size, 0)
  for (const page of pages) {
    assert.equal(page.end.mock.callCount(), 1)
    assert.equal(page.write.mock.callCount(), 0)
  }
  assert.equal(mac.socket.terminate.mock.callCount(), 1)
  assert.equal(close.mock.callCount(), 1)
  assert.equal(mac.codeClosed, "closed")
})

test("stopping Code alone notifies the live page once and quitting later doesn't write again", async (t) => {
  const mac = makeMac(t)
  const close = t.mock.fn()
  mac.code = { documentChanged() {}, close }
  const page = await openPage(t, mac, "one")
  await mac.stopCode()
  assert.equal(page.writableEnded, false)
  assert.equal(page.write.mock.calls[0].arguments[0], "event: code-gone\ndata: {}\n\n")
  await mac.stop()
  await setImmediate()
  assert.equal(page.write.mock.callCount(), 1)
  assert.equal(page.end.mock.callCount(), 1)
  assert.equal(close.mock.callCount(), 1)
})

test("quitting reports Code shutdown failures to every caller", async (t) => {
  const mac = makeMac(t)
  const error = new Error("close failed")
  mac.code = { async close() { throw error } }
  await assert.rejects(mac.stop(), error)
  await assert.rejects(mac.stop(), error)
})
