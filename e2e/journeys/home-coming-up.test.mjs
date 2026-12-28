import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as settle } from "node:timers/promises"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

test("an open Coming up card keeps its place through resizing and a live reorder", async (t) => {
  const rig = await startRig({ next: true })
  let me
  t.after(async () => { try { await me?.close() } finally { await rig.stop() } })
  me = await person(rig, { width: 1263, height: 686, dark: true })
  const { page } = me
  page.setDefaultTimeout(10_000)

  const title = "Northwind Research annual renewal", choice = "Review renewal terms"
  const now = Date.now(), day = 86_400_000
  const renewal = (id, name, days) => ({
    id: "fixture-renewal-" + id, kind: "offer", title: name, at: now, mail_actions: [],
    card: {
      version: 1, type: "renewal", title: name, ends_at: now + days * day, zone: "America/Los_Angeles",
      facts: [{ label: "Amount", value: "$420" }], sources: [],
      steps: [{ id: "review", kind: "task", label: choice, checked: true, task: { title: choice } }],
    },
  })
  const active = renewal("northwind", title, 4)
  const later = renewal("storage", "Studio storage renewal", 5)
  const loaded = () => rig.mac.pageFrames.some(({ to, message }) =>
    to === "page" && message.type === "suggestions" && message.id?.startsWith("suggestions-load-"))
  for (const end = Date.now() + 30_000; !loaded() && Date.now() < end;) await settle(50)
  assert.ok(loaded(), "Home never got its initial suggestions")
  rig.mac.send({ type: "suggestions", suggestions: [
    renewal("studio", "Studio membership renewal", 1), renewal("insurance", "Equipment insurance renewal", 2),
    renewal("maintenance", "Maintenance plan renewal", 3), active, later,
  ] })

  const section = page.locator('section[aria-label="Coming up"]')
  const rows = section.locator("ul > li > button[aria-expanded]")
  const header = rows.filter({ hasText: title })
  const checkbox = section.getByRole("checkbox", { name: /^Review renewal terms\b/ })
  const layout = (width) => page.waitForFunction((width) => {
    const home = document.querySelector('[data-home][data-day="right"]')
    const work = home?.querySelector(".day-work")?.getBoundingClientRect()
    const day = home?.querySelector('[aria-label="Your day"]')?.getBoundingClientRect()
    const timeline = home?.querySelector(".day-grid")?.getBoundingClientRect()
    const coming = home?.querySelector('section[aria-label="Coming up"]')?.getBoundingClientRect()
    if (innerWidth !== width || innerHeight !== 686 || !work || !day || !timeline?.height || !coming?.height) return false
    return width >= 680
      ? day.width > 0 && day.left >= work.right - 1 && day.right <= innerWidth + 1
      : timeline.bottom <= coming.top + 1
  }, width, { timeout: 10_000 })
  const hit = (el) => {
    const { left, top, width, height } = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  }
  const focused = () => checkbox.evaluate((el) => el === document.activeElement)
  const check = async (stage, row, checked) => {
    assert.equal(await section.count(), 1, stage + ": Coming up appears more than once")
    assert.equal(await page.locator("button[aria-expanded]").filter({ hasText: title }).count(), 1, stage + ": renewal is missing or duplicated")
    assert.equal(await section.locator('ul > li > button[aria-expanded="true"]').count(), 1, stage + ": expected one open renewal")
    assert.equal(await rows.nth(row - 1).getAttribute("aria-expanded"), "true", stage + ": the expected row is not open")
    assert.equal(await header.getAttribute("aria-expanded"), "true", stage + ": the renewal closed")
    assert.ok(await checkbox.isVisible(), stage + ": the open renewal went behind the fold")
    assert.equal(await checkbox.getAttribute("aria-checked"), String(checked), stage + ": the choice reset")
    assert.ok(await focused(), stage + ": the checkbox lost keyboard focus")
    const inView = await checkbox.evaluate(hit)
    await checkbox.click({ trial: true })
    assert.ok(await checkbox.evaluate(hit), stage + ": scrolling did not expose a usable checkbox")
    assert.ok(await focused(), stage + ": reaching the checkbox moved keyboard focus")
    t.diagnostic(stage + ": focused, hit-testable, row " + row + (inView ? "; already in view" : "; scrolled to reach it"))
  }
  const toggle = async (checked) => {
    await page.keyboard.press("Space")
    assert.equal(await checkbox.getAttribute("aria-checked"), String(checked))
    assert.ok(await focused(), "Space moved focus away from the choice")
  }

  await header.waitFor()
  await layout(1263)
  assert.ok(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
  assert.equal(await rows.count(), 4)
  await header.focus()
  await page.keyboard.press("Enter")
  await checkbox.focus()
  await check("1263×686 dark, day on the right", 4, true)
  await toggle(false)

  await page.setViewportSize({ width: 680, height: 686 })
  await layout(680)
  await check("680px, day still on the right", 4, false)
  await page.setViewportSize({ width: 679, height: 686 })
  await layout(679)
  await check("679px, day stacked", 4, false)
  rig.mac.send({ type: "suggestion", suggestion: { ...later, card: { ...later.card, ends_at: now + day / 2 } } })
  await section.getByRole("button", { name: /Studio storage renewal/ }).waitFor()
  await check("679px, after the live reorder", 5, false)
  await toggle(true)

  await page.setViewportSize({ width: 680, height: 686 })
  await layout(680)
  await check("680px, back in two columns", 5, true)
  await page.setViewportSize({ width: 1263, height: 686 })
  await layout(1263)
  await check("1263px, day back on the right", 5, true)
  await toggle(false)
  assert.deepEqual(me.errors, [])
})
