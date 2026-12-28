import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { connectMac } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

for (const action of ["click", "Enter"]) test("from an empty Create history, write two builds and a test that waits for both · " + action, async (t) => {
  const rig = await startRig({ core: true })
  let me
  t.after(async () => { await me?.close(); await rig.stop() })
  const runner = await connectMac(rig.mac)
  runner.pins = true
  runner.hello()
  const objects = async (kind) => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind } })).changes.map((c) => c.object)
  const plan = async () => (await objects("plan"))[0]
  const until = async (what, ready) => {
    for (let n = 0; n < 200; n++) {
      if (await ready()) return
      await new Promise((done) => setTimeout(done, 50))
    }
    assert.fail(what)
  }
  assert.deepEqual(await objects("plan"), [])
  me = await person(rig, { width: 1263, height: 686, dark: true })
  await me.go("Create")
  const { page } = me
  const main = page.getByRole("main")
  const button = (name) => main.getByRole("button", { name, exact: true })
  const field = (name) => main.getByRole("textbox", { name, exact: true })
  const task = (name) => main.getByRole("listitem", { name, exact: true })
  const fits = async (target) => {
    await target.scrollIntoViewIfNeeded()
    assert.ok(await target.evaluate((el) => {
      const box = el.getBoundingClientRect()
      return box.left >= 0 && box.right <= innerWidth && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }))
  }
  const goal = "Add a preview to the notes app"
  const titles = ["Build the preview", "Build the toolbar", "Test the preview"]
  await button("Plan a team").click()
  await field("Goal").fill(goal)
  assert.ok(await button("Save draft").isDisabled())
  await field("First task").fill(titles[0])
  await fits(button("Save draft"))
  await button("Save draft").click()
  await button("Start 1 task").waitFor()
  assert.equal((await plan()).goal, goal)
  assert.equal((await plan()).thread, undefined)
  const presses = []
  await page.exposeFunction("tracePlanPress", (event) => presses.push(event))
  await page.evaluate(() => {
    for (const name of ["mousedown", "mouseup", "click", "submit", "input", "focusout"]) document.addEventListener(name, ({ target }) => {
      const button = target.closest("button")
      window.tracePlanPress([name, target.tagName, button?.innerText, button?.disabled, document.querySelector('[aria-label="Add a task"]')?.value.length])
    }, true)
  })
  t.after(() => { if (!t.passed) t.diagnostic(JSON.stringify({ presses: presses.slice(-15), errors: me.errors.map((s) => s.slice(0, 130)) })) })
  const saved = async (edit) => {
    const at = rig.mac.pageFrames.length, before = await plan()
    await edit()
    const frames = () => rig.mac.pageFrames.slice(at)
    const sent = () => frames().find(({ to, message }) => to === "mac" && message.command?.op === "plan.update")?.message
    await until("the editor did not send the change", sent)
    const update = sent()
    assert.equal(update.command.expect, before.revision)
    const reply = () => frames().find(({ to, message }) => to === "page" && message.id === update.id)?.message
    await until("the editor did not hear back", reply)
    assert.equal(reply().type, "core", reply().code)
    assert.equal((await plan()).revision, reply().revision)
  }
  const add = field("Add a task")
  for (const title of titles.slice(1)) {
    await add.fill(title)
    await saved(() => action === "click" ? button("Add this task").click() : add.press("Enter"))
    await until("task not saved", async () => (await plan()).pieces.some((p) => p.title === title))
    await until("task still in the box", async () => !(await add.inputValue()))
  }
  const tester = task(titles[2])
  const instructions = "Check keyboard focus and opening a preview from the toolbar."
  const text = tester.getByRole("textbox", { name: /is asked/ })
  await text.fill("")
  assert.equal(await button("Start 3 tasks").count(), 0)
  await text.fill(instructions)
  await saved(() => text.press("Tab"))
  await until("instructions not saved", async () => (await plan()).pieces[2].text === instructions)
  await tester.getByRole("button", { name: "Runs on MacBook Pro" }).click()
  await page.getByRole("option", { name: "MacBook Pro" }).waitFor()
  assert.equal(await page.getByRole("option", { name: "No computer" }).count(), 0)
  await page.keyboard.press("Escape")
  for (const [i, title] of titles.slice(0, 2).entries()) {
    await tester.getByRole("button", { name: /^Waits for/ }).click()
    await saved(() => page.getByRole("menuitemcheckbox", { name: title }).click())
    await until("dependency not saved", async () => (await plan()).pieces[2].after.length === i + 1)
    await page.keyboard.press("Escape")
  }
  const reviewed = await plan()
  const [a, b, check] = reviewed.pieces
  assert.deepEqual(check.after, [a.id, b.id])
  assert.equal(await task(titles[0]).getByRole("button", { name: /^Waits for/ }).count(), 1)
  await task(titles[0]).getByRole("button", { name: /^Waits for/ }).click()
  await page.getByRole("menuitemcheckbox", { name: titles[1] }).waitFor()
  assert.equal(await page.getByRole("menuitemcheckbox", { name: titles[2] }).count(), 0)
  await page.keyboard.press("Escape")
  const start = button("Start 3 tasks")
  await fits(start)
  await page.setViewportSize({ width: 392, height: 686 })
  await fits(start)
  await fits(tester.getByRole("button", { name: "Waits for " + titles.slice(0, 2).join(", ") }))
  assert.equal((await objects("thread")).filter((thread) => thread.plan).length, 0)
  assert.equal(runner.started.length, 0)
  assert.equal(rig.model.requests.some(({ body }) => [goal, ...titles, instructions].some((text) => JSON.stringify(body).includes(text))), false)
  await start.click()
  await until("builders did not start", () => runner.started.length === 2)
  const sent = rig.mac.pageFrames.filter(({ message }) => message.command?.op === "plan.start")
  assert.deepEqual(sent.map(({ message }) => message.command.expect), [reviewed.revision])
  assert.deepEqual(runner.started.map((one) => one.text).sort(), titles.slice(0, 2).sort())
  assert.deepEqual((await plan()).pieces.map((p) => p.state), ["going", "going", "waiting"])
  assert.deepEqual(me.errors.filter((error) => !/WebSocket|ERR_/.test(error)), [])
})
