import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig
before(async () => { rig = await startRig({ next: true }) })
after(async () => { await rig?.stop() })

const macNames = ["Moved the design review", "Added the release reminder"]
const brainNames = ["Drafted the weekly recap", "Filed the planning notes"]
const delivered = (texts, make) => texts.map((text, i) => make(text, i))

function history(first) {
  const now = Date.now()
  const mac = rig.mac
  const send = mac.send
  const received = new EventEmitter()
  const clock = (newer, index) => now - (newer ? 1 : 4) * 60_000 - index * 10_000
  mac.activity = delivered(macNames, (text, i) => ({
    id: "mac-lately-" + i, text, at: clock(first === "did", i), app: "Calendar", verified: true, undoable: true,
  }))
  const did = delivered(brainNames, (text, i) => ({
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
    stop() { mac.send = send; mac.activity = [] },
  }
}

const lately = (page) => page.getByRole("region", { name: "Lately" })
const names = (region) => region.locator("button[aria-expanded], button:disabled").allInnerTexts()
const bot = (page) => page.getByRole("list", { name: "Everyone" }).getByRole("button", { name: "Remy", exact: true }).last()
const px = (value) => Math.round(value * 100) / 100

async function measure(me, frames, first) {
  const { page } = me
  await me.go("Bots")
  const region = lately(page)
  const start = first === "activity" ? macNames : brainNames
  const added = first === "activity" ? brainNames : macNames
  await region.getByText(start[1], { exact: true }).waitFor()
  assert.deepEqual(await names(region), start)
  const target = first === "activity" ? region.getByRole("button", { name: "Undo", exact: true }).first()
    : region.getByRole("button", { name: start[0], exact: true })
  await target.focus()
  await target.scrollIntoViewIfNeeded()
  const before = await target.boundingBox(), botBefore = await bot(page).boundingBox()
  const x = before.x + before.width / 2, y = before.y + before.height / 2
  await page.mouse.move(x, y)
  await target.evaluate((node) => {
    const onClick = (event) => {
      if (!event.detail) return
      node.dataset.probeClicked = "yes"
      event.stopPropagation()
    }
    node.addEventListener("click", onClick)
  })
  await page.mouse.down()
  await frames.release()
  await region.getByText(added[1], { exact: true }).waitFor()
  assert.deepEqual(await names(region), [...added, ...start])
  const after = await target.boundingBox(), botAfter = await bot(page).boundingBox()
  const underPointer = await target.evaluate((node, [x, y]) => node.contains(document.elementFromPoint(x, y)), [x, y])
  await page.mouse.up()
  const pointerClick = await target.getAttribute("data-probe-clicked") === "yes"
  const focusKept = await target.evaluate((node) => document.activeElement === node)
  console.log("Lately", JSON.stringify({ first, viewport: page.viewportSize(), receiptDy: px(after.y - before.y),
    botDy: px(botAfter.y - botBefore.y), underPointer, pointerClick, focusKept }))
  assert.equal(focusKept, true)
  if (first === "did") {
    await target.press("Enter")
    assert.equal(await target.getAttribute("aria-expanded"), "true")
    await region.getByText("This was part of the weekly review.", { exact: true }).waitFor()
  }
}

for (const options of [{ width: 1263, height: 686, dark: true }, { width: 375, height: 686, dark: false }]) {
  test(`Lately combines both histories at ${options.width}px without losing the focused receipt`, { timeout: 60_000 }, async () => {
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
