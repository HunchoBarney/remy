import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

test("a personal Reply shows the recorded hosted run once, after multiple tool rounds and on reopening", { timeout: 45_000 }, async (t) => {
  const rig = await startRig({ next: true, model: { thinks: 0 } })
  let me
  t.after(async () => { await me?.close(); await rig.stop() })
  const title = "Weekend ideas"
  const request = "What else is on my list?"
  const first = "We can look at your weekend plans."
  const progress = "I’m checking your list."
  const finished = "Here are the rest of your options."
  const rounds = []
  rig.model.override = (body) => {
    const user = body.input?.findLast?.(({ role }) => role === "user")
    if (user?.content === title) return first
    if (user?.content !== request) return
    const n = body.input.filter(({ type }) => type === "function_call_output").length
    return n < 2 ? { tool: "look", args: { kind: "thread" } } : finished
  }
  const respond = rig.model.respond
  rig.model.respond = async (body) => {
    const result = await respond(body)
    const response = result[1]
    const user = body.input?.findLast?.(({ role }) => role === "user")
    if (user?.content === title) response.usage = { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } }
    if (user?.content === request) {
      const n = body.input.filter(({ type }) => type === "function_call_output").length
      rounds.push(n)
      response.usage = { input_tokens: 210 + n * 100, output_tokens: 14 + n * 4, input_tokens_details: { cached_tokens: n * 64 } }
      if (n === 0) response.output.unshift({ type: "message", role: "assistant", id: "msg_usage_progress", status: "completed",
        content: [{ type: "output_text", text: progress, annotations: [] }] })
    }
    return result
  }
  me = await person(rig, { width: 1263, height: 686, dark: true })
  await me.go("Chat")
  assert.equal((await me.ask(title)).text, first)
  const find = () => {
    const log = me.page.getByRole("log", { name: "Conversation" })
    return log.locator("summary").filter({ hasText: "Hosted chat usage" })
  }
  const initial = find().first()
  await initial.click()
  assert.match(await initial.locator("..").innerText(), /USD\s*0\.00/)
  await initial.click()

  const box = me.page.getByRole("textbox", { name: "Reply", exact: true })
  await box.fill(request)
  await box.press("Enter")
  await me.sees(finished)
  const verify = async () => {
    const tab = find().nth(1)
    await tab.waitFor()
    assert.equal(await find().count(), 2)
    assert.match(await tab.locator("../..").innerText(), /Here are the rest of your options\./)
    assert.doesNotMatch(await tab.locator("../..").innerText(), /I’m checking your list\./)
    const receipt = tab.locator("..")
    assert.equal(await receipt.locator("dl").isVisible(), false)
    await tab.focus()
    await tab.press("Enter")
    assert.deepEqual(await receipt.locator("dd").allInnerTexts().then((values) => values.slice(1)), ["930", "192", "54"])
    assert.match(await receipt.innerText(), /Less than USD\s*0\.01/)
    assert.match(await receipt.innerText(), /isn’t a bill or a measure of your coding subscription/)
    assert.ok(await receipt.evaluate((el) => el.scrollWidth <= el.clientWidth))
    await tab.click()
  }
  assert.deepEqual(rounds, [0, 1, 2])
  await verify()
  await me.page.setViewportSize({ width: 320, height: 686 })
  await verify()

  await rig.restart()
  await me.reopen()
  await me.page.setViewportSize({ width: 1263, height: 686 })
  await me.go("Home")
  await me.page.locator("button").filter({ hasText: title }).first().click()
  await verify()
  assert.deepEqual(rounds, [0, 1, 2])
})
