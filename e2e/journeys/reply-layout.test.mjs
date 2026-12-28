import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

function holdReviews(mac) {
  const send = mac.send.bind(mac)
  const earlier = []
  let saved = false
  let next = Promise.withResolvers()
  mac.send = (message) => {
    if (message.type === "mail.review") {
      if (saved) next.resolve(message)
      else earlier.push(message)
      return
    }
    send(message)
    if (message.type === "mail.draft") {
      saved = true
      for (const reply of earlier.splice(0)) send(reply)
    }
  }
  return async () => {
    const message = await next.promise
    next = Promise.withResolvers()
    return {
      ready: (details) => { saved = false; send(details ? { ...message, review: { ...message.review, ...details } } : message) },
      fail: () => send({ type: "error", id: message.id, error: "Could not check the latest messages in this conversation. Reconnect to Gmail and try again." }),
    }
  }
}

async function measure(box, stage, enabled) {
  const row = await box.evaluate((el) => {
    const rect = (node) => {
      const { x, y, width, height } = node.getBoundingClientRect()
      const hit = document.elementFromPoint(x + width / 2, y + height / 2)
      return [x, y, width, height, node.contains(hit)]
    }
    const send = [...el.querySelectorAll("button")].find((button) => button.textContent.startsWith("Send"))
    return {
      send: rect(send),
      attach: rect(el.querySelector('[aria-label="Attach"]')),
      discard: rect(el.querySelector('[aria-label="Discard"]')),
      draft: rect(el.querySelector('[aria-label="Draft"]')),
      note: rect(el.querySelector('input[aria-label="What Remy’s draft should say"]')),
      words: rect(el.querySelector("textarea")),
      overflow: el.scrollWidth - el.clientWidth,
      scroll: el.closest("[data-mail-scroll]").scrollTop,
    }
  })
  console.log(stage, JSON.stringify(row))
  assert.equal(row.overflow, 0, stage)
  for (const key of ["send", "attach", "discard", "draft", "note", "words"]) {
    const hit = row[key].pop()
    assert.ok(row[key][2] > 0, stage + " " + key)
    assert.equal(hit, key !== "send" || enabled, stage + " " + key)
  }
  return row
}

function delayOffer(rig) {
  const { messageId } = rig.services.world.gmail.inbox.find((mail) => mail.subject === "Dinner Saturday?")
  const send = rig.mac.send.bind(rig.mac)
  const dinner = (offer) => offer.id.endsWith(":" + messageId)
  const suggestion = {
    id: "gmail.next:gmail:" + messageId, kind: "offer", title: "Dinner Saturday?", at: Date.now(),
    mail_actions: [{ kind: "draft_reply", label: "Draft reply" }],
  }
  let shown = false
  rig.mac.send = (message) => {
    if (message.type === "suggestion" && dinner(message.suggestion)) return
    if (message.type !== "suggestions") return send(message)
    const suggestions = message.suggestions.filter((offer) => !dinner(offer))
    if (shown) suggestions.push(suggestion)
    send({ ...message, suggestions })
  }
  return () => {
    shown = true
    send({ type: "suggestion", suggestion })
  }
}

async function openReply(t, width, lateOffer = false) {
  const rig = await startRig({ connected: ["gmail"], next: true })
  const showOffer = lateOffer && delayOffer(rig)
  const flow = width === 1280
  const me = await person(rig, { width, height: flow ? 800 : 686, dark: !flow })
  t.after(async () => { await me.close(); await rig.stop() })
  const { page } = me
  page.setDefaultTimeout(10_000)
  await me.go("Mail")
  await page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Dinner Saturday?" }).first().click()
  await page.locator("[data-mail-reader]").getByRole("button", { name: "Reply", exact: true }).first().click()
  const box = page.getByRole("group", { name: "Reply", exact: true })
  const words = box.getByRole("textbox", { name: "Message", exact: true })
  const send = box.getByRole("button", { name: /^Send/ })
  const review = box.getByRole("region", { name: "Gmail reply review" })
  return { rig, flow, me, page, box, words, send, review, showOffer }
}

for (const width of [1263, 420, 320]) test("Mail reply targets without a recipient at " + width, { timeout: 45_000 }, async (t) => {
  const { rig, me, box, words, send, review } = await openReply(t, width)
  const address = "jordan.lee@gmail.com"
  const remove = box.getByRole("button", { name: "Remove " + address, exact: true })
  const to = box.getByRole("combobox", { name: "To", exact: true })
  let offsets
  const record = async (stage, ready = false) => {
    assert.equal(await send.isEnabled(), ready)
    assert.equal(await review.count(), ready ? 1 : 0)
    const row = await measure(box, width + " recipient-" + stage, ready)
    const top = row.words[1]
    const positions = [row.send, row.attach, row.discard, row.draft, row.note].map(([x, y, w, h]) => [x, y - top, w, h])
    offsets ??= positions
    assert.deepEqual(positions, offsets, stage)
    return [top, row.scroll]
  }
  const restore = async () => {
    await to.fill(address)
    await to.press("Enter")
    await review.waitFor()
  }
  const blank = await record("blank")
  await remove.click()
  const missing = await record("missing")
  await words.press("x")
  assert.deepEqual(await record("first"), missing)
  await words.press("Backspace")
  assert.deepEqual(await record("last"), missing)
  await to.focus()
  await box.locator('label[for$="-message"]').click()
  assert.ok(await words.evaluate((el) => el === document.activeElement))
  await words.press("x")
  await restore()
  assert.deepEqual(await record("restored", true), blank)
  await remove.click()
  assert.deepEqual(await record("removed"), missing)
  await restore()
  assert.deepEqual(await record("again", true), blank)
  await words.press("Backspace")
  assert.deepEqual(await record("cleared"), blank)
  assert.equal(await words.inputValue(), "")
  assert.deepEqual(rig.services.outbox, [])
  assert.deepEqual(me.errors, [])
})

for (const width of [1263, 420, 320, 1280]) test("Mail reply targets while checking at " + width, { timeout: 45_000 }, async (t) => {
  const { rig, flow, me, page, box, words, send, review } = await openReply(t, width)
  const checkDetails = async (state) => {
    const sizes = await review.evaluate((el) => {
      const pane = el.firstElementChild
      const warning = el.lastElementChild.getBoundingClientRect()
      return {
        height: pane.clientHeight, content: pane.scrollHeight,
        top: warning.top, bottom: warning.bottom,
        visible: warning.top >= 0 && warning.bottom <= innerHeight && warning.bottom <= el.getBoundingClientRect().bottom + 1,
      }
    })
    console.log(width, state, JSON.stringify(sizes))
    if (state === "review") assert.ok(sizes.height >= sizes.content)
    assert.ok(sizes.height > 0 && sizes.visible)
  }
  const pending = box.getByText("Checking the conversation…")
  const saved = box.getByText("Draft saved", { exact: true })
  const hold = holdReviews(rig.mac)
  if (flow) await words.fill("Count me in for Saturday.")
  await words.fill("Yes, count both of us in for Saturday at 7!")
  await pending.waitFor()
  const start = await measure(box, width + " typing", false)
  await saved.waitFor()
  const first = await hold()
  await pending.waitFor()
  assert.ok(await send.isDisabled())
  await words.press("Meta+Enter")
  const steady = async (stage, enabled = false) => {
    assert.equal(await send.isEnabled(), enabled)
    assert.deepEqual(await measure(box, width + " " + stage, enabled), start, stage)
  }
  await steady("pending")
  first.ready()
  await review.waitFor()
  await steady("ready", true)
  await checkDetails("review")
  await words.press("Tab")
  assert.ok(await review.evaluate((el) => el.contains(document.activeElement)))
  await page.keyboard.press("Tab")
  assert.ok(await send.evaluate((el) => el === document.activeElement))

  const text = "Yes, count both of us in for Saturday at 8!"
  await words.fill(text)
  await pending.waitFor()
  assert.equal(await review.count(), 0)
  await steady("changed")
  await saved.waitFor()
  const second = await hold()
  await pending.waitFor()
  await steady("rechecking")
  second.fail()
  const retry = box.getByRole("button", { name: "Check again" })
  await retry.waitFor()
  await steady("failed")
  await words.press("Tab")
  assert.ok(await retry.evaluate((el) => el === document.activeElement))
  await page.keyboard.press("Enter")
  await pending.waitFor()
  const third = await hold()
  await steady("retry")
  const subject = "Updated venue and final guest list for Saturday’s neighbourhood dinner"
  const signature = "Jordan Lee\nCommunity partnerships\nNorthwind Industries\nbartholomew.fitzgerald@northwind-industries-holdings.example.com"
  third.ready({ subject, signature })
  await review.waitFor()
  await steady("recovered", true)
  await checkDetails("long")
  assert.ok((await review.textContent()).includes(subject))
  assert.ok((await review.textContent()).includes(signature))
  await words.press("Tab")
  const details = review.locator(":focus")
  assert.ok(await details.evaluate((el) => el.scrollTop === 0 && el.scrollWidth === el.clientWidth && el.scrollHeight > el.clientHeight))
  await page.keyboard.press("End")
  await page.waitForFunction(() => {
    const el = document.activeElement
    return el.scrollTop + el.clientHeight >= el.scrollHeight - 1
  })
  await steady("scrolled", true)
  assert.equal(await words.inputValue(), text)
  assert.deepEqual(rig.services.outbox, [])
  assert.deepEqual(me.errors, [])
})

for (const width of [1263, 420, 320]) test("Mail reply targets through upload and save at " + width, { timeout: 45_000 }, async (t) => {
  const { rig, me, page, box, send, review, showOffer } = await openReply(t, width, width === 1263)
  const mac = rig.mac, receive = mac.receive.bind(mac)
  const file = Promise.withResolvers(), draft = Promise.withResolvers()
  const hold = holdReviews(mac)
  const forward = mac.send.bind(mac)
  mac.receive = (message) => message.type === "mail.attach" ? file.resolve(message) : receive(message)
  mac.send = (message) => message.type === "mail.draft" ? draft.resolve(message) : forward(message)
  const before = await measure(box, width + " before-file", false)
  await box.locator('input[type="file"]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("note") })
  const request = await file.promise
  mac.receive = receive
  await box.getByRole("progressbar", { name: "Attaching note.txt" }).waitFor({ state: "attached" })
  assert.equal(await review.count(), 0)
  assert.ok(await send.isDisabled())
  const uploading = await measure(box, width + " uploading", false)
  assert.equal(uploading.words[3], before.words[3])
  assert.ok(uploading.scroll >= before.scroll)
  forward({ type: "mail.attached", id: request.id, key: "upload-1" })
  const saved = await draft.promise
  assert.equal(saved.id, mac.pageFrames.find(({ message }) => message.type === "mail.draft.save").message.id)
  assert.ok(saved.draft && saved.opened && saved.version)
  await box.getByText("Saving", { exact: true }).waitFor()
  assert.ok(await send.isDisabled())
  assert.deepEqual(await measure(box, width + " saving", false), uploading)
  mac.send = forward
  forward(saved)
  await box.getByText("Draft saved", { exact: true }).waitFor()
  const current = await hold()
  await box.getByText("Checking the conversation…").waitFor()
  if (showOffer) {
    const offer = page.locator("[data-mail-reader]").getByRole("button", { name: "Draft reply", exact: true })
    assert.equal(await offer.count(), 0)
    assert.deepEqual(await measure(box, width + " before-offer", false), uploading)
    showOffer()
    await offer.waitFor()
    console.log(width, "offer", JSON.stringify(await offer.boundingBox()))
  }
  assert.deepEqual(await measure(box, width + " file-review", false), uploading)
  current.ready()
  await review.waitFor()
  assert.ok(await send.isEnabled())
  assert.deepEqual(await measure(box, width + " file-ready", true), uploading)
  const warning = await review.getByText(/sending again could deliver twice/).evaluate((el) => {
    const { top, bottom } = el.getBoundingClientRect()
    const pane = el.closest("[data-mail-scroll]").getBoundingClientRect()
    return { top, bottom, visible: top >= pane.top && bottom <= Math.min(pane.bottom, innerHeight) }
  })
  console.log(width, "file-warning", JSON.stringify(warning))
  assert.ok(warning.visible)
  assert.equal(mac.pageFrames.filter(({ message }) => message.type === "mail.draft.save").length, 1)
  assert.deepEqual(rig.services.outbox, [])
  assert.deepEqual(me.errors, [])
})
