import assert from "node:assert/strict"
import { connectMac } from "../lib/runner.mjs"

export const name = "bots-reopen"
export const description = "A saved bot and real Lately receipts survive a window reopen, and only the chosen bot is paused or resumed"

export async function run({ createSession, step }) {
  const session = await createSession({ connected: [], width: 1263, height: 686, dark: true })
  const runner = await connectMac(session.mac)
  const main = () => session.page.getByRole("main")
  const everyone = () => main().getByRole("list", { name: "Everyone", exact: true })
  const inEveryone = (name) => everyone().getByRole("button", { name, exact: true }).last()
  const heading = () => main().getByRole("heading", { level: 2 })
  const button = (name) => main().getByRole("button", { name, exact: true })
  const enabled = (name) => button(name).and(main().locator("button:enabled"))
  const disabled = (name) => button(name).and(main().locator("button:disabled"))
  const runnerReady = () => main().getByText("Codex available on its Mac", { exact: true })
  const setPaused = async (action, botId, paused) => {
    const from = session.mac.pageFrames.length
    const [request] = await Promise.all([
      session.page.waitForRequest((request) => {
        if (request.method() !== "POST" || new URL(request.url()).pathname !== "/native/remy") return false
        const message = request.postDataJSON()
        const command = message?.command
        return message?.type === "core.change" && command?.op === "agent.update" &&
          command.agent === botId && command.set?.paused === paused
      }, { timeout: 10_000 }),
      enabled(action).click(),
    ])
    const { id } = request.postDataJSON()
    assert.ok(typeof id === "string" && id, action + " did not send a request ID")
    const reply = await session.mac.waitForPageReply(id, from)
    assert.equal(reply.type, "core", action + " failed: " + (reply.error ?? reply.type))
    assert.equal(reply.made, botId, action + " acknowledged a different bot")
  }
  const readAgent = async (id) => {
    const reply = await session.get({ op: "read", kind: "agent", id })
    assert.equal(reply.type, "core", reply.error)
    const agent = reply.changes.find(({ object }) => object.id === id)?.object
    assert.ok(agent, "Core did not return the requested bot")
    return agent
  }

  const [target, other] = await step("Save the target in Home and add a second bot on the same Mac and project", async () => {
    await session.area("Bots")
    await session.page.getByText("New bot").first().click()
    await session.page.getByRole("textbox", { name: "What should it do?" }).fill("Check the notes-api build")
    await session.page.getByRole("button", { name: /^Create / }).click()
    await enabled("Run now").waitFor()
    const name = (await heading().innerText()).trim()
    const reply = await session.get({ op: "list", kind: "agent" })
    assert.equal(reply.type, "core", reply.error)
    const target = reply.changes.find(({ object }) => object.name === name)?.object
    assert.ok(target?.project && target.runner, "The saved bot has no managed project and Mac")
    assert.ok(!target.paused, "The saved bot starts paused")
    const created = await session.change({
      op: "agent.create",
      agent: { name: "Review build notes", instructions: "Review the example build notes.", project: target.project, runner: target.runner, tools: ["code"] },
    })
    assert.equal(created.type, "core", created.error)
    assert.ok(created.made && created.made !== target.id)
    return [target, await readAgent(created.made)]
  })

  const receiptIds = []
  for (const title of ["Check the example checklist", "Review the example release notes"]) {
    const result = await session.mac.ask({ type: "tasks.create", task: { list: "remy", title } })
    assert.equal(result.type, "tasks", result.error)
    assert.ok(result.made?.activity, "Creating a to-do did not return a receipt")
    receiptIds.push(result.made.activity)
  }
  assert.notEqual(receiptIds[0], receiptIds[1])
  const shownReceipts = async () => {
    const result = await session.mac.ask({ type: "did.get" })
    assert.equal(result.type, "did", result.error)
    const saved = result.items.filter(({ id }) => receiptIds.includes(id)).map(({ id, text, at }) => ({ id, text, at }))
    assert.equal(saved.length, receiptIds.length, "Core did not keep both to-do receipts")
    const lately = main().getByRole("region", { name: "Lately", exact: true })
    for (const { text } of saved) {
      assert.match(text, /^Added “.+” to your tasks$/)
      await lately.getByText(text, { exact: true }).waitFor()
    }
    const rows = await lately.locator("button[aria-expanded], button:disabled").allInnerTexts()
    return rows.flatMap((text) => saved.filter((item) => item.text === text.trim()))
  }

  const before = await step("Read the visible Lately receipts before closing the window", async () => {
    await session.page.getByRole("navigation", { name: "Bots", exact: true }).getByRole("button", { name: "Everyone", exact: true }).click()
    const receipts = await shownReceipts()
    assert.equal(receipts.length, receiptIds.length, "Lately should show each synthetic receipt once")
    assert.ok(receipts[0].at >= receipts[1].at, "Lately should show newer receipts first")
    return receipts
  })

  await step("Reopen Everyone with both bots and the same Lately receipts, then open the saved bot", async () => {
    await session.area("People")
    await session.reopen()
    await session.area("Bots")
    await inEveryone(other.name).waitFor()
    await inEveryone(target.name).waitFor()
    assert.deepEqual(await shownReceipts(), before, "Lately changed the saved receipt IDs, order or text on reopen")
    await inEveryone(target.name).click()
    await heading().getByText(target.name, { exact: true }).waitFor()
    await runnerReady().waitFor()
    await enabled("Run now").waitFor()
  })

  await step("Pause and resume only the reopened bot, without starting a run", async () => {
    const frames = session.mac.pageFrames.length
    await setPaused("Pause", target.id, true)
    await enabled("Resume").waitFor()
    await disabled("Run now").waitFor()
    assert.equal((await readAgent(target.id)).paused, true)
    assert.deepEqual(await readAgent(other.id), other, "Pausing the saved bot changed the other bot")

    await setPaused("Resume", target.id, null)
    await enabled("Pause").waitFor()
    await enabled("Run now").waitFor()
    assert.ok(!(await readAgent(target.id)).paused, "Core still has the saved bot paused")
    assert.deepEqual(await readAgent(other.id), other, "Resuming the saved bot changed the other bot")

    const commands = session.mac.pageFrames.slice(frames)
      .filter(({ to, message }) => to === "mac" && message.type === "core.change")
      .map(({ message }) => message.command)
    assert.deepEqual(commands.filter(({ op }) => op === "agent.update").map(({ agent, set }) => [agent, set]), [
      [target.id, { paused: true }],
      [target.id, { paused: null }],
    ])
    assert.ok(!commands.some(({ op }) => op === "agent.run"), "The browser tried to start a bot")
    assert.equal(runner.started.length, 0, "The test unexpectedly started work on the mock Mac")
  })
  assert.deepEqual(session.errors, [])
}
