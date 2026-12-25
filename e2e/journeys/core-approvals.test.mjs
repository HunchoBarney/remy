import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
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
  await card("priya").getByRole("button", { name: "Send", exact: true }).click()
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

test("three notices at once cover nothing he is asked to approve, on Home, in the conversation and in a card he opens", async () => {
  const { page } = me
  const main = page.getByRole("main"), notices = page.locator("[data-sonner-toast]").filter({ hasText: "Removing Wash van" })
  const text = Array.from({ length: 24 }, (_, n) => "Line " + (n + 1) + " of what Sam will read.").join("\n")
  rig.model.override = (body) => {
    const input = JSON.stringify(body.input)
    if (!input.includes("Write to Sam about the lease") || body.text?.format) return
    return input.includes("He has been asked") ? "It's ready for you." : [{ tool: "apps", args: { action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "sam@acme.co", subject: "The lease", body: text } }, id: "call_9_" + "0".repeat(40) }]
  }
  await me.go("Home")
  await me.ask("Write to Sam about the lease")
  const card = page.getByRole("article", { name: /^Send an email to sam/ })
  await card.first().waitFor()

  for (let n = 1; n <= 3; n++) {
    const said = await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "issue.create", issue: { title: "Wash van " + n, assignee: "me" } } })
    assert.ok(said.made, said.error)
  }
  assert.ok((await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "issue.create", issue: { title: "Paint the van", assignee: "me" } } })).made)
  await me.go("Tasks")
  // Undo stays for 6 seconds, which is too short to look at every page on a busy machine.
  await page.evaluate(() => { const real = window.setTimeout; window.setTimeout = (run, ms, ...rest) => real(run, ms === 6000 ? 600_000 : ms, ...rest) })
  for (let n = 1; n <= 3; n++) {
    await page.getByRole("option", { name: "Wash van " + n }).click()
    await page.getByRole("dialog").getByRole("button", { name: "Remove to-do" }).click()
    await page.getByRole("dialog").waitFor({ state: "detached" })
    await notices.nth(n - 1).waitFor()
  }

  /** What of the card he can't reach by scrolling: its buttons, and the first and last of what he would send. */
  const covered = (on) => on.evaluate(async (card) => {
    const reach = (box) => { const at = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return at && card.contains(at) }
    const missed = []
    for (const button of card.querySelectorAll("button")) {
      button.scrollIntoView({ block: "center", behavior: "instant" })
      await new Promise((done) => setTimeout(done, 300))
      if (!reach(button.getBoundingClientRect())) missed.push(button.innerText)
    }
    const words = [...card.querySelectorAll("*")].findLast((el) => /Line 1 of/.test(el.value ?? el.textContent) && /Line 24 of/.test(el.value ?? el.textContent))
    for (const block of words ? ["start", "end"] : []) {
      words.scrollIntoView({ block, behavior: "instant" })
      await new Promise((done) => setTimeout(done, 300))
      const box = words.getBoundingClientRect(), y = block === "start" ? box.top + 6 : box.bottom - 6
      if (!reach({ x: box.x, y, width: 60, height: 0 })) missed.push(block + " of the email")
    }
    const box = card.getBoundingClientRect(), end = card.closest("[data-page]")?.getBoundingClientRect().bottom ?? innerHeight
    for (const one of document.querySelectorAll("[data-sonner-toast]")) {
      const lies = one.getBoundingClientRect()
      if (lies.left < box.right && box.left < lies.right && lies.top < Math.min(box.bottom, end) && box.top < lies.bottom) missed.push("under a notice")
    }
    return missed
  })
  const looks = async (where, on = card.first()) => {
    await on.waitFor()
    await page.mouse.move(5, 5)
    for (const [width, height] of [[1263, 686], [1000, 686], [1600, 900]]) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(700)
      assert.equal(await notices.count(), 3)
      assert.deepEqual(await covered(on), [], where + " at " + width)
    }
  }
  await page.getByRole("option", { name: "Paint the van" }).click()
  await looks("in a to-do he opened", page.getByRole("dialog"))
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "detached" })
  await me.go("Home")
  await page.getByRole("button", { name: /^Needs you/ }).first().click()
  await looks("in Needs you")
  await me.go("Home")
  await page.getByRole("button", { name: /Write to Sam about the lease/ }).first().click()
  await main.getByText("It's ready for you.").waitFor()
  await looks("in the conversation")
  await card.first().getByRole("button", { name: "Send" }).click()
  await card.first().waitFor({ state: "detached" })
  for (let tries = 0; rig.services.outbox.at(-1)?.to !== "sam@acme.co"; tries++) { assert.ok(tries < 200, "the email he approved was never sent"); await page.waitForTimeout(50) }
  assert.deepEqual(me.errors, [])
})
