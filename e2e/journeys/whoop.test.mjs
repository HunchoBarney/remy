import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** His WHOOP from Connect to Disconnect, against a stand-in for WHOOP. The Brain, its pages and Home are real. */
const NIGHT = /7h 21m asleep · 67% recovery/
/** The stand-in's numbers, as WHOOP sends them and as the Brain does. */
const READINGS = /\b(?:13860000|5520000|7080000|61\.7345)\b|"(?:asleep|performance|hrv|resting)":|7h 21m|67% recovery/
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const files = (dir) => readdirSync(dir, { recursive: true }).map((name) => join(dir, name)).filter((path) => statSync(path).isFile())

for (const core of [true, false]) describe(core ? "in the new app" : "in today's app", () => {
  let rig, me, page
  const logs = []
  before(async () => {
    rig = await startRig({ core, whoop: true, connected: ["gmail", "googlecalendar"], log: (line) => logs.push(line) })
    me = await person(rig, { width: 1263, height: 686, dark: true })
    page = me.page
    page.setDefaultTimeout(10_000)
    await me.sees("Design review", 20_000)
  })
  after(async () => { await me?.close(); await rig?.stop() })

  const line = () => page.locator(".day-whoop")
  const settings = async () => {
    await me.go("Settings")
    await button("Apps").click()
  }
  const home = async () => { await me.go("Home"); if (core) await button("Today").click(); await me.sees("Design review") }
  const again = async () => { await settings(); await line().waitFor({ state: "hidden" }); await home() }
  const button = (name) => page.getByRole("button", { name, exact: true })
  /** His browser: the link Remy opened, WHOOP's page, and back to Remy. */
  async function signIn(answer) {
    await me.sees("Continue in your browser")
    const whoop = await me.context.newPage()
    const asked = whoop.waitForRequest((request) => request.url().startsWith("https://api.prod.whoop.com/"))
    // The rig's browser can't reach WHOOP, so its page never loads: only its address counts.
    await whoop.goto(rig.opened.at(-1)).catch(() => {})
    await whoop.close()
    const tab = await me.context.newPage()
    await tab.goto(rig.whoop.allow((await asked).url(), answer))
    const said = await tab.locator("body").innerText()
    await tab.close()
    return said
  }

  test("he connects WHOOP and Home shows last night and today's recovery", async () => {
    assert.equal(await line().count(), 0)
    await settings()
    await me.shot("whoop-apps-" + core)
    await page.locator("div", { has: page.getByText("WHOOP", { exact: true }) }).last().locator("xpath=..").getByRole("button", { name: "Connect" }).click()
    assert.match(await signIn("no"), /You didn't allow it, so nothing changed\./)
    assert.equal(rig.whoop.signedIn, false)
    await button("Cancel").click()
    await page.locator("div", { has: page.getByText("WHOOP", { exact: true }) }).last().locator("xpath=..").getByRole("button", { name: "Connect" }).click()
    assert.match(await signIn("yes"), /WHOOP is connected\./)
    await button("Disconnect").waitFor()
    await home()
    await line().getByText(NIGHT).waitFor()
    await me.shot("whoop-home-" + core)
    await line().click()
    for (const what of ["Last night", "3h 51m", "91%", "62 ms", "53 bpm"]) await me.sees(what)
    await me.shot("whoop-card-" + core)
    await page.keyboard.press("Escape")
  })

  test("what he asks Remy, what the Brain keeps and logs, and what Home saves hold no reading", async () => {
    await me.ask("How did I sleep last night, and what's on my calendar tomorrow?")
    await rig.mac.ask({ type: "feed.get" })
    await sleep(500)
    assert.match(JSON.stringify(rig.mac.pageFrames.filter(({ message }) => message.type === "whoop.day")), READINGS)
    for (const path of files(rig.dir)) assert.doesNotMatch(readFileSync(path, "latin1"), READINGS, path)
    assert.ok(readFileSync(join(rig.dir, "model.jsonl"), "utf8").includes("How did I sleep last night"))
    assert.doesNotMatch(logs.join("\n"), READINGS)
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }])), READINGS)
  })

  test("a sign-in WHOOP let run out is renewed, and one it ended asks him to sign in again", async () => {
    rig.whoop.access.clear()
    await again()
    const renewals = () => rig.whoop.calls.filter(({ grant }) => grant === "refresh_token").length
    for (const until = Date.now() + 10_000; !renewals() && Date.now() < until;) await sleep(50)
    await line().getByText(NIGHT).waitFor()
    assert.equal(renewals(), 1)
    rig.whoop.revokeAll()
    await again()
    await line().getByText("WHOOP signed out").click()
    await button("Reconnect").click()
    assert.match(await signIn("yes"), /WHOOP is connected\./)
    await page.keyboard.press("Escape")
    await line().getByText(NIGHT).waitFor()
  })

  test("Home says it in a few words when there is no score, no sleep or no answer", async () => {
    rig.whoop.sleep({ state: "PENDING_SCORE" }, null)
    await again()
    await line().getByText("Sleep not scored yet").waitFor()
    rig.whoop.sleep({ nap: true })
    await again()
    await line().getByText("No sleep from last night").waitFor()
    rig.whoop.sleep({}, null)
    await again()
    await line().getByText(/7h 21m asleep(?! ·)/).waitFor()
    for (const status of [500, 429]) {
      rig.whoop.fault = (method) => method === "GET" ? { status, headers: { "x-ratelimit-reset": "1" } } : undefined
      await again()
      await line().getByText("Couldn't load WHOOP").waitFor()
      rig.whoop.fault = () => undefined
      await sleep(1_100)
    }
    rig.whoop.sleep()
    await line().click()
    await button("Retry").click()
    await me.sees("3h 51m")
    await page.keyboard.press("Escape")
  })

  test("he disconnects, and Home says WHOOP confirmed it only once WHOOP has", async () => {
    await settings()
    rig.whoop.fault = (method) => method === "DELETE" ? { status: 503 } : undefined
    await button("Disconnect").click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Disconnect" }).click()
    await me.sees("Disconnected here · WHOOP hasn't confirmed it yet")
    assert.equal(rig.whoop.signedIn, true)
    rig.whoop.fault = () => undefined
    await rig.mac.ask({ type: "whoop.disconnect" })
    await me.sees("Disconnected · WHOOP confirmed it")
    assert.equal(rig.whoop.signedIn, false)
    await home()
    assert.equal(await line().count(), 0)
    assert.deepEqual(me.errors, [])
  })
})

test("before setup, Settings says what the server is missing; with the switch off, WHOOP isn't there", async () => {
  for (const [brainVars, shown] of [[{ WHOOP_CLIENT_SECRET: "" }, "Remy's server needs your WHOOP Client Secret"], [{ WHOOP: "off" }, undefined]]) {
    const rig = await startRig({ core: true, whoop: true, brainVars, connected: ["gmail"] })
    let me
    try {
      me = await person(rig)
      await me.go("Settings")
      await me.page.getByRole("button", { name: "Apps", exact: true }).click()
      await me.sees("Gmail")
      if (shown) await me.sees(shown)
      else assert.doesNotMatch(await me.text(), /WHOOP/)
      assert.equal(rig.mac.features.includes("whoop"), shown !== undefined)
    } finally { await me?.close(); await rig.stop() }
  }
})
