import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

function holdReviews(mac) {
  const send = mac.send.bind(mac)
  let saved = false
  let next = Promise.withResolvers()
  mac.send = (message) => {
    if (message.type === "mail.draft") saved = true
    if (saved && message.type === "mail.review") return next.resolve(message)
    send(message)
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

for (const width of [1263, 420, 320]) test("Mail reply targets while checking at " + width, { timeout: 45_000 }, async (t) => {
  const rig = await startRig({ connected: ["gmail"], next: true })
  const me = await person(rig, { width, height: 686, dark: true })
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
  const pending = box.getByText("Checking the conversation…")
  const saved = box.getByText("Draft saved", { exact: true })
  const hold = holdReviews(rig.mac)
  await words.fill("Yes, count both of us in for Saturday at 7!")
  await saved.waitFor()
  const first = await hold()
  await pending.waitFor()
  assert.ok(await send.isDisabled())
  await words.press("Meta+Enter")
  const start = await measure(box, width + " pending", false)
  const steady = async (stage, enabled = false) => {
    assert.equal(await send.isEnabled(), enabled)
    assert.deepEqual(await measure(box, width + " " + stage, enabled), start, stage)
  }
  first.ready()
  await review.waitFor()
  await steady("ready", true)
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
