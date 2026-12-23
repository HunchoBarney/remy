import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ next: true, connected: ["gmail"], keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  me = await person(rig, { width: 1280, height: 860 })
  me.page.setDefaultTimeout(10_000)
})
after(async () => { await me?.close(); await rig?.stop() })

test("two emails asked for at once wait on a card each, and a yes to one sends only that one", async () => {
  const { page } = me
  const main = page.getByRole("main"), card = (who) => main.getByRole("article", { name: new RegExp("^Send an email to " + who) })
  const send = (n, to, body) => ({ tool: "apps", args: { action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: to, subject: "Friday", body } }, id: "call_" + n + "_" + "0".repeat(40) })
  rig.model.override = (body) => {
    const input = JSON.stringify(body.input)
    if (!input.includes("Tell Priya and Dana about Friday") || body.text?.format) return
    return /it's done/.test(input) ? "Priya has it." : input.includes("He has been asked") ? "Both are ready for you." : [send(1, "priya.shah@acme.co", "Friday at 7 works for me."), send(2, "dana@acme.co", "I can't make Friday.")]
  }
  await me.ask("Tell Priya and Dana about Friday")
  await card("dana").waitFor()
  await card("priya").getByText("Friday at 7 works for me.").waitFor()

  await page.getByRole("button", { name: /^Needs you/ }).first().click()
  await card("dana").waitFor()
  await card("priya").getByRole("button", { name: "Send" }).click()
  await card("priya").waitFor({ state: "detached" })
  await card("dana").getByText("I can't make Friday.").waitFor()
  for (let tries = 0; !rig.services.outbox.length && tries < 100; tries++) await page.waitForTimeout(50)

  await me.go("Home")
  await page.getByRole("button", { name: /Tell Priya and Dana about Friday/ }).first().click()
  await main.getByText("Priya has it.").waitFor()
  await card("dana").getByRole("button", { name: "Not now" }).click()
  await card("dana").getByRole("button", { name: "Send" }).waitFor({ state: "detached" })
  assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["priya.shah@acme.co"])
  assert.deepEqual(me.errors, [])
})
