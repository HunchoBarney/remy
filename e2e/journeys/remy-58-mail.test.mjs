import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Mail waits for Remy's judgment, and still shows after the fallback grace when the judge is off. */
const ROOM = { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" }
const NAMES = ["Dana Wu", "Jordan Lee", "Marcus Bell", "Mom", "Priya Shah"]
const ALL = [...NAMES, "Greg Hollis", "Lena Ortiz", "Theo Park"].sort()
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
const needsReply = async (me) => {
  await me.go("Mail")
  const reply = button(/^Needs reply/, me.page)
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
    const after = await homeNeeds(me)
    assert.deepEqual(namesIn(after.text, ALL), expected)
    assert.equal(after.count, before.count + expected.length, `Home's Needs you count went from ${before.count} to ${after.count}`)
    assert.deepEqual(me.errors, [])
  } finally { await me?.close(); await rig.stop() }
})
