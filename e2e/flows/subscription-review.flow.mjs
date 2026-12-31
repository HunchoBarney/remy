import assert from "node:assert/strict"
import { connectMac } from "../lib/runner.mjs"
import { validateState } from "../lib/visual.mjs"
import * as create from "./create-and-chat.flow.mjs"
import * as navigation from "./navigation.flow.mjs"
import * as resilience from "./resilience.flow.mjs"

const observe = async (session, state) => {
  const button = session.page.getByRole("button", { name: "Run now", exact: true })
  const messages = await session.page.locator("[data-sonner-toast]").allInnerTexts()
  const notices = messages.filter((text) => /offline|connect|server/i.test(text))
  const linked = Boolean(session.mac.features?.includes("core.v1"))
  const ready = linked && (await session.get({ op: "list", kind: "runner" })).changes.some(({ object }) => object.online && object.kind === "mac" && object.codex === "managed")
  console.log(JSON.stringify({ state, linked, ready, notices: notices.length, distinct: new Set(notices).size, toasts: messages.length, disabled: await button.isDisabled() }))
}

const record = async (session, flowName, state, options, saveShots = true) => {
  await session.page.evaluate(() => document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))))
  if (state === "bots-created" || state === "offline-bot" || state === "restored-bot" || state === "coding-bot") await observe(session, state)
  const result = await validateState(session, state, { ...options, flowName, saveShots })
  if (flowName === "plan-compact") assert.deepEqual([result.metrics.vw, result.metrics.vh, result.metrics.theme], [1263, 686, "dark"])
  assert.deepEqual(result.failures, [], state + ": " + result.failures.join("; "))
}

async function compact({ createSession }) {
  const session = await createSession({ width: 1263, height: 686, dark: true })
  const { page } = session
  const main = page.getByRole("main")
  const shot = (state, expectArea) => record(session, "plan-compact", state, { expectArea })
  const button = (name) => page.getByRole("button", { name, exact: true })
  const prompt = main.getByRole("heading", { name: "Use your ChatGPT plan" })
  const newBot = page.getByText("New bot", { exact: true }).first()
  await session.setTheme("dark")
  await session.area("Create")
  await prompt.waitFor()
  await session.sees("Create → Connect ChatGPT")
  assert.equal(await button("New goal").count(), 0)
  await shot("locked-create", "code")
  await session.area("Bots")
  await prompt.waitFor()
  assert.equal(await newBot.count(), 0)
  await shot("locked-bots", "bots")

  const mac = await connectMac(session.mac)
  await newBot.waitFor()
  await shot("eligible-bots", "bots")
  await newBot.click()
  await page.getByRole("textbox", { name: "What should it do?" }).fill("Check the notes-api build")
  const launch = page.getByRole("button", { name: /^Create / })
  await launch.waitFor()
  assert.equal(await launch.isEnabled(), true)
  await shot("new-coding-bot", "bots")
  await launch.click()
  await button("Run now").waitFor()
  await session.sees("Codex available on its Mac")
  await session.sees("App accounts")
  assert.equal(await button("Run now").isEnabled(), true)
  await shot("coding-bot", "bots")
  session.mac.setOnline(false)
  await session.sees("Reconnect to Remy to check your ChatGPT plan.")
  assert.equal(await main.getByText("Codex available on its Mac", { exact: true }).count(), 0)
  assert.equal(await button("Run now").isDisabled(), true)
  await shot("offline-bot", "bots")
  session.mac.setOnline(true)
  for (const end = Date.now() + 10000; !session.mac.features?.includes("runner.v1");) {
    assert.ok(Date.now() < end, "Mac did not reconnect")
    await page.waitForTimeout(50)
  }
  mac.hello()
  await session.sees("Codex available on its Mac")
  assert.equal(await button("Run now").isEnabled(), true)
  await shot("restored-bot", "bots")

  await session.area("Create")
  const box = main.getByPlaceholder("What should we build?")
  const draft = "Check the notes-api build"
  await box.fill(draft)
  await shot("eligible-create", "code")
  for (const codex of ["limited", "refused"]) {
    mac.codex = codex
    mac.hello()
    await session.sees(codex === "limited" ? /Check Usage in ChatGPT/ : /Codex access couldn’t be verified/)
    await shot(codex + "-create", "code")
  }
  mac.codex = "managed"
  mac.hello()
  await box.waitFor()
  assert.equal(await box.inputValue(), draft)
  await shot("restored-create", "code")
  assert.deepEqual(mac.started, [])
  assert.equal(session.model.requests.some((r) => JSON.stringify(r).includes(draft)), false)
}

function replay(source, states) {
  const name = "plan-review-" + source.name
  return { name, async run({ createSession }) {
    let at = performance.now()
    const remaining = new Set(states)
    await source.run({ createSession, async checkState(session, state, options) {
      const stepMs = Math.round(performance.now() - at)
      await record(session, name, state, { ...options, stepMs }, remaining.delete(state))
      at = performance.now()
    } })
    assert.deepEqual([...remaining], [])
  } }
}

export const flows = [
  { name: "plan-compact", run: compact },
  replay(create, ["create-home", "create-issues", "create-issue-commented", "create-pulls"]),
  replay(navigation, ["light-code", "light-bots", "dark-code", "dark-bots"]),
  replay(resilience, ["bots-created", "reopen-bot-retained"]),
]
