import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Mail waits for Remy's judgment, and still shows after the fallback grace when the judge is off. */
const ROOM = { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" }
const NAMES = ["Dana Wu", "Jordan Lee", "Marcus Bell", "Mom", "Priya Shah"]
const ALL = [...NAMES, "Greg Hollis", "Lena Ortiz", "Theo Park"].sort()
const HOME_FALLBACK = ["Dana Wu", "Jordan Lee", "Marcus Bell", "Mom"]
/** Older mail nobody has judged, on pages that load once Needs you is open. None of it waits for an answer. */
const OLDER = ["Dr. Amari's office", "Maya Chen", "Sam Ortiz"]
/** Longer than an email waits for Remy's judgment (MAIL_FALLBACK_MS). */
const GRACE = 27_000
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const eventually = async (read, expected, wait = 30_000) => {
  for (const until = Date.now() + wait; Date.now() < until; await settle(200)) if (JSON.stringify(await read()) === JSON.stringify(expected)) break
  assert.deepEqual(await read(), expected)
}
const button = (name, within) => within.getByRole("button", { name })
const conversations = (me) => me.page.locator("[aria-label=Conversations] [role=listitem]")
const badge = (me) => me.page.evaluate(() => Number.parseInt(document.querySelector("nav[aria-label=Areas] button[aria-label=Mail]")?.getAttribute("aria-description") ?? "0"))
const mailRows = (rig) => rig.mac.pageFrames.findLast(({ to, message }) => to === "page" && Array.isArray(message.mail))?.message.mail
const mailLoaded = (rig) => Boolean(mailRows(rig)?.some((row) => row.app === "gmail" && row.reply_expected === null))
const pagedIn = (rig) => {
  const names = new Set(rig.mac.pageFrames.flatMap(({ to, message }) => to === "page" && message.type === "mail.page" ? message.page?.rows ?? [] : []).flatMap((row) => row.people.map((one) => one.name)))
  return OLDER.filter((name) => names.has(name))
}
const needsReply = async (me) => {
  await me.go("Mail")
  const reply = button(/^Needs you/, me.page)
  if (await reply.count() === 0) return []
  await reply.click()
  return (await conversations(me).allInnerTexts()).map((row) => row.split("\n")[1]).sort()
}
const homeNeeds = async (me) => {
  await me.go("Home")
  const side = me.page.getByRole("navigation", { name: "Home" })
  const count = await side.evaluate((nav) => {
    const row = [...nav.querySelectorAll("button")].find((one) => one.textContent?.includes("Needs you"))
    return Number((row?.textContent ?? "").replace(/\D+/g, "")) || 0
  })
  await side.getByRole("button", { name: /^Needs you/ }).click()
  await me.page.locator("[data-item]").first().waitFor({ timeout: 15_000 }).catch(() => {})
  return { count, text: (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ") }
}
const namesIn = (text, names) => names.filter((name) => text.includes(name))

for (const [how, options, wait, expected, setup] of [
  ["a slow judge", { model: { thinks: 12_000 } }, 30_000, NAMES],
  ["the judge off", { brainVars: { MAIL_JUDGE: "off" } }, 40_000, ALL],
  ["the judge fails", {}, 40_000, ALL, (rig) => { rig.model.override = (body) => ["mail_judgments", "mail_intents"].includes(body.text?.format?.name) ? "not json" : undefined }],
]) test(`mail waits for judgment and falls back after the grace when ${how}`, async () => {
  const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: ROOM, ...options })
  setup?.(rig)
  let me
  try {
    me = await person(rig)
    await me.sees("Design review", 30_000)
    await eventually(() => mailLoaded(rig), true, 20_000)
    assert.equal(await badge(me), 0)
    assert.deepEqual(await needsReply(me), [])
    const before = await homeNeeds(me)
    assert.deepEqual(namesIn(before.text, ALL), [])
    await eventually(() => badge(me), expected.length, wait)
    await eventually(() => needsReply(me), expected, wait)
    if (expected === ALL) {
      await eventually(() => pagedIn(rig), OLDER)
      for (const until = Date.now() + GRACE; Date.now() < until; await settle(500)) assert.equal(await badge(me), expected.length, "The number moved after older mail loaded")
      assert.deepEqual(await needsReply(me), expected)
      assert.ok(rig.mac.pageFrames.some(({ to, message }) => to === "page" && Array.isArray(message.items) &&
        message.items.some((item) => item.app === "gmail" && item.title === "Christmas Eve" && item.reply_expected === null &&
          item.snippet?.startsWith("Are you still coming for Christmas Eve?"))), "The unjudged Home feed carries the visible Christmas Eve question")
      const rows = mailRows(rig)
      for (const [title, asks] of [
        ["Contract redlines, need your OK", false],
        ["Dinner Saturday?", true],
        ["Intro call this week?", false],
        ["Christmas Eve", true],
        ["Re: Q4 deck", false],
        ["Water shutoff Wednesday 9 to 12", false],
      ]) {
        const row = rows?.find((one) => one.app === "gmail" && one.title === title)
        assert.ok(row, `Missing Home mail evidence: ${title}`)
        assert.equal(row.asks === true, asks, title)
      }
    }
    const after = await homeNeeds(me)
    const expectedHome = expected === ALL ? HOME_FALLBACK : NAMES
    assert.deepEqual(namesIn(after.text, ALL), expectedHome)
    assert.equal(after.count, before.count + expectedHome.length, `Home's Needs you count went from ${before.count} to ${after.count}`)
    assert.deepEqual(me.errors, [])
  } finally { await me?.close(); await rig.stop() }
})
