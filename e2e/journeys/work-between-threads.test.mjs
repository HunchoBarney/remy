import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ brainVars: { RIG_SCRIPTED_WORK: "on" }, next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  me = await person(rig, { width: 1280, height: 860 })
  me.page.setDefaultTimeout(10_000)
})
after(async () => { await me?.close(); await rig?.stop() })

test("a bot passes work only to bots that may use no more than it, and its result comes back to the one that asked", async () => {
  const { page } = me
  const main = page.getByRole("main")
  const list = async (kind) => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind } })).changes.map(({ object }) => object)
  for (const [name, tools] of [["Scout", ["agents"]], ["Keeper", ["tasks"]]]) await rig.mac.ask({ type: "core.change", key: crypto.randomUUID(), command: { op: "agent.create", agent: { name, instructions: "Help with trips.", tools } } })
  let lead
  rig.model.override = (body) => {
    if (body.text?.format) return
    const input = JSON.stringify(body.input), at = body.input.at(-1), last = JSON.stringify(at)
    if (input.includes("You are Scout")) return input.includes("Pack the canoe") ? "The canoe is free on Saturday."
      : at.type === "function_call_output" ? { tool: "start_work", args: { work: [{ title: "Canoe list", text: "Add a to-do: Pack the canoe", agent: "Keeper" }] } } : { tool: "tell_work", args: { thread: lead, text: "Add a to-do: Pay for the canoe" } }
    const asked = at.role === "user" && /Add a to-do: ([\w ]+)/.exec(last)?.[1]
    if (asked) return { tool: "add_task", args: { title: asked } }
    if (!input.includes("Look into the lake trip")) return input.includes("Add a to-do") ? "Added." : undefined
    return input.includes("free on Saturday") ? "You can have the canoe on Saturday." : input.includes("Started") ? "Scout is looking." : { tool: "start_work", args: { work: [{ title: "Find a canoe", text: "Is the canoe free?", agent: "Scout" }] } }
  }
  const watch = setInterval(async () => { lead ??= (await list("thread").catch(() => [])).find(({ title }) => /Look into the lake trip/.test(title))?.id }, 20)
  await me.ask("Look into the lake trip")
  await main.getByText("You can have the canoe on Saturday.").waitFor({ timeout: 30_000 })
  clearInterval(watch)
  await page.waitForTimeout(1_500)
  await me.shot("lead")
  const scout = (await list("agent")).find(({ name }) => name === "Scout").id
  assert.equal((await list("run")).filter(({ agent }) => agent === scout).length, 1)
  await me.go("Tasks")
  await page.waitForTimeout(500)
  await me.shot("to-dos")
  assert.equal(await main.getByText(/the canoe/).count(), 0)
  assert.equal((await list("thread")).some(({ title }) => title === "Canoe list"), false)
  assert.deepEqual(me.errors, [])
})
