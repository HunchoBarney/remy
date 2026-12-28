import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { after, before, test } from "node:test"
import { connectMac } from "../lib/runner.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig
before(async () => {
  rig = await startRig({ next: true, brainVars: { RUNNERS: "on" } })
  await connectMac(rig.mac)
})
after(async () => { await rig?.stop() })

const macNames = ["Moved the design review", "Added the release reminder"]
const brainNames = ["Drafted the weekly recap", "Filed the planning notes"]

function history(first) {
  const now = Date.now()
  const mac = rig.mac
  const send = mac.send
  const received = new EventEmitter()
  const clock = (newer, index) => now - (newer ? 1 : 4) * 60_000 - index * 10_000
  const activity = macNames.map((text, i) => ({
    id: "mac-lately-" + i, text, at: clock(first === "did", i), app: "Calendar", verified: true, undoable: true,
  }))
  mac.activity = activity
  const did = brainNames.map((text, i) => ({
    id: "lately-" + i, text, at: clock(first === "activity", i), state: "done", agent: "remy", why: "This was part of the weekly review.",
  }))
  const last = first === "activity" ? "did" : "activity"
  let held
  mac.send = function (frame) {
    if (frame.type === "did" && frame.id) frame = { ...frame, items: did, more: false }
    if (frame.type === last && (last === "did" ? frame.id : Array.isArray(frame.items))) {
      held = frame
      received.emit("held")
      return
    }
    return send.call(this, frame)
  }
  return {
    async release() {
      if (!held) await once(received, "held", { signal: AbortSignal.timeout(15_000) })
      send.call(mac, held)
    },
    markDelivered(text) {
      if (first === "activity") send.call(mac, { type: "activity", item: { ...activity[1], text } })
      else send.call(mac, { type: "did", items: [{ ...did[1], text }] })
    },
    stop() { mac.send = send; mac.activity = [] },
  }
}

const lately = (page) => page.getByRole("region", { name: "Lately" })
const names = (region) => region.locator("button[aria-expanded], button:disabled").allInnerTexts()
const bot = (page) => page.getByRole("list", { name: "Everyone" }).getByRole("button", { name: "Remy", exact: true }).last()
const px = (value) => Math.round(value * 100) / 100

const push = (id, text) => rig.mac.send({ type: "did", items: [
  { id, text, at: Date.now(), state: "done", agent: "remy" },
] })

async function measure(me, frames, first) {
  const { page } = me
  const start = first === "activity" ? macNames : brainNames
  const added = first === "activity" ? brainNames : macNames
  await me.go("Bots")
  const region = lately(page)
  await region.getByText(start[1], { exact: true }).waitFor()
  assert.deepEqual(await names(region), start)
  const target = first === "activity" ? region.getByRole("button", { name: "Undo", exact: true }).first()
    : region.getByRole("button", { name: start[0], exact: true })
  await target.focus()
  await target.scrollIntoViewIfNeeded()
  const before = await target.boundingBox(), botBefore = await bot(page).boundingBox()
  const x = before.x + before.width / 2, y = before.y + before.height / 2
  await page.mouse.move(x, y)
  if (first === "activity") await target.evaluate((node) => {
    const onClick = (event) => {
      if (!event.detail) return
      node.dataset.probeClicked = "yes"
      event.stopPropagation()
    }
    node.addEventListener("click", onClick)
  })
  await page.mouse.down()
  await frames.release()
  const marker = first === "activity" ? "Added the launch reminder" : "Filed the meeting notes"
  frames.markDelivered(marker)
  await region.getByText(marker, { exact: true }).waitFor()
  const whilePressed = await names(region)
  const after = await target.boundingBox(), botAfter = await bot(page).boundingBox()
  const underPointer = await target.evaluate((node, [x, y]) => node.contains(document.elementFromPoint(x, y)), [x, y])
  await page.mouse.up()
  const pointerClick = first === "activity" ? await target.getAttribute("data-probe-clicked") === "yes"
    : await target.getAttribute("aria-expanded") === "true"
  const focusKept = await target.evaluate((node) => document.activeElement === node)
  const receiptDx = px(after.x + after.width / 2 - x), receiptDy = px(after.y + after.height / 2 - y)
  const botDy = px(botAfter.y - botBefore.y)
  console.log("Lately", JSON.stringify({ first, viewport: page.viewportSize(), receiptDx, receiptDy, botDy,
    underPointer, pointerClick, focusKept }))
  assert.deepEqual(whilePressed, [start[0], marker])
  assert.ok(Math.abs(receiptDx) <= 0.5 && Math.abs(receiptDy) <= 0.5)
  assert.ok(Math.abs(botDy) <= 0.5)
  assert.equal(underPointer, true)
  assert.equal(pointerClick, true)
  assert.equal(focusKept, true)
  await region.getByText(added[1], { exact: true }).waitFor()
  const sorted = [...added, start[0], marker]
  assert.deepEqual(await names(region), sorted)
  if (first === "did") {
    await region.getByText("This was part of the weekly review.", { exact: true }).waitFor()
    await target.press("Enter")
    assert.equal(await target.getAttribute("aria-expanded"), "false")
  }

  const live = "Checked the launch checklist"
  push("lately-live", live)
  await region.getByText(live, { exact: true }).waitFor()
  assert.deepEqual(await names(region), [live, ...sorted])

  if (first === "did") {
    await bot(page).focus()
    await target.scrollIntoViewIfNeeded()
    await target.evaluate((node) => node.addEventListener("pointerdown", (event) => {
      node.dataset.pressedPointer = String(event.pointerId)
    }, { once: true }))
    const box = await target.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    const arrived = "Sent the launch summary"
    push("lately-cancelled", arrived)
    const cancelledMarker = "Filed the launch notes"
    frames.markDelivered(cancelledMarker)
    await region.getByText(cancelledMarker, { exact: true }).waitFor()
    const updated = [live, ...added, start[0], cancelledMarker]
    assert.deepEqual(await names(region), updated)
    const pointerId = Number(await target.getAttribute("data-pressed-pointer"))
    assert.ok(pointerId > 0)
    await target.dispatchEvent("pointercancel", { pointerId, bubbles: true })
    await region.getByText(arrived, { exact: true }).waitFor()
    assert.deepEqual(await names(region), [arrived, ...updated])
    await page.mouse.move(1, 1)
    await page.mouse.up()
    assert.equal(await target.getAttribute("aria-expanded"), "false")
  }
}

for (const options of [{ width: 1263, height: 686, dark: true }, { width: 375, height: 686, dark: false }]) {
  test(`Lately keeps a pressed receipt in place at ${options.width}px`, { timeout: 60_000 }, async () => {
    let me, frames = history("activity")
    try {
      me = await person(rig, options)
      await measure(me, frames, "activity")
      frames.stop()
      frames = history("did")
      await me.reopen()
      await measure(me, frames, "did")
    } finally {
      frames.stop()
      await me?.close()
    }
  })
}
