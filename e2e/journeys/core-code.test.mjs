import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { addPc, Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

let rig, me, runner
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
/** The Mac reconnects as one that also takes coding runs. */
const codes = async () => {
  runner ??= new Runner(rig.mac)
  rig.mac.runner = runner
  runner.write = (message) => rig.mac.write(message)
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  rig.mac.setOnline(true)
  await until("the Mac never came online", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
}
const get = (query) => rig.mac.ask({ type: "core.get", query })
const change = (command, key = randomUUID()) => rig.mac.ask({ type: "core.change", key, command })
const thread = async (id) => { const { changes, events } = await get({ op: "read", kind: "thread", id }); return { ...changes.find((one) => one.kind === "thread").object, said: events.flatMap(({ body }) => body.type === "message" ? [body.from + ": " + body.text] : []) } }

before(async () => { rig = await startRig({ core: true, owner: true, connected: ["linear"], brainVars: { RUNNERS: "on" } }); await codes(); me = await person(rig) })
after(async () => { await me?.close(); await rig?.stop() })

const addRepository = async (typed, repo) => {
  const page = me.page, box = page.getByRole("textbox", { name: "Repository" })
  await page.getByRole("main").getByRole("button", { name: "Repositories" }).click()
  await page.getByRole("button", { name: "Add a repository" }).click()
  await box.fill(typed)
  await me.page.evaluate(() => { const bridge = window.remy, receive = bridge.receive; window.heard = []; bridge.receive = (message) => { receive(message); window.heard.push(message.id) } })
  const from = rig.mac.pageFrames.length
  await box.press("Enter")
  await page.getByText(repo, { exact: true }).waitFor()
  // It shows before it is saved, and no work starts until the page has heard that it is.
  await until("the repository never finished saving", () => {
    const frames = rig.mac.pageFrames.slice(from), sent = frames.filter((one) => one.message.command?.op === "project.update").map((one) => one.message.id)
    const saved = frames.find((one) => one.to === "page" && one.message.type !== "error" && sent.includes(one.message.id))
    return saved && me.page.evaluate((id) => window.heard.includes(id), saved.message.id)
  })
  await page.keyboard.press("Escape")
}
/** One agent takes it, instead of a team. A choice he made and didn't send is still there when he comes back. */
const alone = async () => {
  await me.page.getByRole("main").getByRole("button", { name: /^(A team|Remy)$/ }).click()
  await me.page.getByRole("option", { name: "Remy" }).click()
}

test("a Linear issue starts coding work with the issue in it, and starting it twice makes no second issue", async () => {
  const project = await until("missing open project", async () => (await get({ op: "list", kind: "project" })).changes.find(({ object }) => object.folders.some((f) => f.folder === "f1"))?.object.id)
  const linear = { project, source: { app: "linear", id: "lin-1", url: "https://linear.app/acme/issue/ENG-7" }, key: "ENG-7", title: "Webhook retry fires twice when Stripe is slow", body: "Two rows appear in payments." }
  const [{ issue }] = (await change({ op: "issue.import", issues: [linear] })).imported
  assert.deepEqual((await change({ op: "issue.import", issues: [linear] })).imported, [{ issue, new: false }])
  const mac = (await get({ op: "open" })).changes.find((one) => one.kind === "runner" && one.object.id !== "brain").object
  const { made } = await change({ op: "thread.create", issue, runner: mac.id, text: "Fix it and open a pull request" })
  const started = await until("the Mac never got it", () => runner.started.find((one) => one.thread === made))
  assert.deepEqual([started.issue, started.text], ["ENG-7", "Fix it and open a pull request"])
  assert.match(started.context, /<untrusted_data source="linear">\nWebhook retry fires twice when Stripe is slow\nTwo rows appear in payments\.\n<\/untrusted_data>\nhttps:\/\/linear\.app/)
  await until("the issue never moved", async () => (await get({ op: "read", kind: "issue", id: issue })).changes[0].object.state === "in_progress")
  runner.report(started.run, { type: "message", text: "The retry had no key. Fixed." },
    { type: "result", key: "pr", result: { kind: "pull_request", title: "One row per webhook", url: "https://github.com/acme/billing/pull/12", pull_request: { state: "open", checks: "passing" } } }, { type: "state", state: "done" })
  await until("the issue never went to review", async () => (await get({ op: "read", kind: "issue", id: issue })).changes[0].object.state === "in_review")
  assert.equal(rig.model.requests.filter((asked) => JSON.stringify(asked).includes("Webhook retry fires twice")).length, 0, "coding runs on his ChatGPT plan, not on Remy's own model calls")
})

test("Chat knows about his coding tasks", async () => {
  await me.go("Chat")
  const { text } = await me.ask("Is my coding work done?")
  assert.match(text, /Webhook retry fires twice when Stripe is slow: done/)
})

test("a coding task starts on the computer that has the project, or on the one he picks, with the repository he added", async (t) => {
  const pc = await addPc(rig, "Studio PC")
  t.after(() => pc.close())
  const refused = await change({ op: "thread.create", runner: pc.id, text: "Unsupported PC task" })
  assert.equal(refused.code, "refused")
  const studio = rig.makeMac("studio")
  t.after(() => studio.stop())
  await studio.signIn((await rig.invite()).code)
  const second = studio.runner = Object.assign(new Runner(studio), { name: "Studio Mac", folders: [] })
  await studio.start()
  await until("Studio Mac never joined", () => studio.features?.includes("runner.v1"))
  second.hello()
  const status = async () => (await get({ op: "list", kind: "runner" })).changes.find(({ object }) => object.name === second.name)?.object
  await until("Studio Mac has no plan", async () => (await status())?.codex === "managed")
  const main = me.page.getByRole("main"), box = main.getByRole("textbox").first(), option = (name) => me.page.getByRole("option", { name })
  const computer = (name) => main.getByRole("button", { name: "Runs on " + name, exact: true })
  const send = async (text) => { await box.fill(text); await me.page.keyboard.press("Enter") }
  const got = (who, text) => until("it never reached " + who.name, () => who.started.find((one) => one.text === text))

  await me.go("Create")
  await addRepository("https://github.com/acme/notes-api", "acme/notes-api")
  await alone()

  await send("Add a test for empty notes")
  await got(runner, "Add a test for empty notes")

  await me.go("Create")
  await alone()
  await computer("MacBook Pro").click()
  await option(second.name).waitFor()
  assert.equal(await option(pc.name).count(), 0)
  await option(second.name).click()
  // The picker hands the focus back to its button once it has closed, which would take it from what he types next.
  await computer(second.name).and(me.page.locator(":focus")).waitFor()
  await main.getByText("Open this project’s folder in Remy on the selected Mac.").waitFor()
  await box.fill("Rename the seed job")
  assert.equal(await main.getByRole("button", { name: "Send", exact: true }).isDisabled(), true)
  assert.equal(second.started.length, 0)
  second.folders = [{ folder: "studio-notes", name: "notes-api", repo: "acme/notes-api" }]
  second.hello()
  await main.getByText("Open this project’s folder in Remy on the selected Mac.").waitFor({ state: "detached" })
  await box.press("Enter")
  const renamed = await got(second, "Rename the seed job")
  assert.equal(renamed.folder, "studio-notes")
  assert.deepEqual(renamed.project.repos.map(({ repo }) => repo), ["acme/notes-api"])
  assert.deepEqual([runner.started.length, second.started.length, pc.started.length], [2, 1, 0])
  assert.equal(rig.model.requests.some((request) => /Unsupported PC task|Rename the seed job|Add a test for empty notes/.test(JSON.stringify(request))), false)

  studio.setOnline(false)
  await until("Studio Mac still eligible", async () => (await status())?.online === false)
  await me.go("Create")
  await alone()
  await computer("MacBook Pro").click()
  await option("MacBook Pro").waitFor()
  await option(second.name).waitFor({ state: "detached" })
  assert.equal(await option(pc.name).count(), 0)
  await me.page.keyboard.press("Escape")
})

test("a task he began on the Mac keeps its name and conversation after quitting, even one begun with no connection", async () => {
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  const { run, thread: id } = runner.begin("Describe the seed script", "What does the seed script do?")
  runner.report(run, { type: "message", text: "It adds three notes." }, { type: "state", state: "done" })
  rig.mac.setOnline(true)
  await until("the Mac never came back", () => rig.mac.features)
  runner.hello()
  await until("the task never arrived", async () => JSON.stringify(await get({ op: "open" })).includes(id))
  await until("its answer never arrived", async () => (await thread(id)).state === "done")
  await rig.restart()
  await until("the Mac never came online", () => rig.mac.features)
  const { title, said } = await thread(id)
  assert.deepEqual([title, said], ["Describe the seed script", ["me: What does the seed script do?", "agent: It adds three notes."]])
  assert.equal((await get({ op: "list", kind: "thread", text: "seed script" })).changes.length, 1, "search finds it")
})

test("Create makes a project, messages one helper and stops the group without stopping other work", async () => {
  await codes()
  await me.reopen()
  await me.go("Create")
  const main = me.page.getByRole("main")
  const button = (name) => main.getByRole("button", { name, exact: typeof name === "string" })
  await main.getByRole("button", { name: /^notes-api|^Project/ }).first().click()
  await me.page.getByRole("option", { name: "New project" }).click()
  const name = main.getByRole("textbox", { name: "Project name" })
  await name.fill("Northstar")
  await name.press("Enter")
  await button("Northstar").waitFor()
  const project = (await get({ op: "list", kind: "project" })).changes.find(({ object }) => object.name === "Northstar").object.id
  await addRepository("acme/northstar", "acme/northstar")
  runner.folders.push({ folder: "north", name: "Northstar", repo: "acme/northstar" })
  runner.hello()
  await main.getByText("Open this project’s folder in Remy on the selected Mac.").waitFor({ state: "detached" })
  await alone()
  const box = main.getByRole("textbox").first()
  await box.fill("Check the launch plan")
  await box.press("Enter")
  const first = await until("the Mac never got the new project", () => runner.started.find((one) => one.text === "Check the launch plan"))
  runner.report(first.run, { type: "usage", usage: { input: 100, output: 20, cached: 60, session: "talk" } }, { type: "state", state: "done" })
  await until("the first run never ended", async () => (await thread(first.thread)).state === "done")
  await change({ op: "thread.send", thread: first.thread, text: "Check it again" })
  const lead = await until("the Mac never got the second run", () => runner.started.find((one) => one.text === "Check it again"))
  assert.equal((await thread(lead.thread)).project, project)
  await main.getByRole("log", { name: "Conversation" }).waitFor()
  const child = { run: "run_" + randomUUID(), thread: "thr_" + randomUUID() }
  runner.runs.set(child.run, { active: true, next: 1, reports: [] })
  runner.write({ type: "runner.begin", ...child, parent: lead.run, title: "Read the checklist" })
  runner.report(lead.run, { type: "usage", usage: { input: 150, output: 40, cached: 80, session: "talk" } })
  runner.report(child.run, { type: "state", state: "running" })
  // Both of the lead's runs are in one conversation, so the second one's total has the first's in it.
  await main.getByText("190+ tokens", { exact: true }).waitFor()
  runner.report(child.run, { type: "usage", usage: { input: 60, output: 10, session: "other" } })
  await main.getByText("260 tokens", { exact: true }).waitFor()
  await button("Token usage: 260 tokens").click()
  const receipt = me.page.getByRole("dialog", { name: "Token usage" })
  await receipt.getByText("3 of 3 runs reported").waitFor()
  for (const summary of await receipt.locator("summary").all()) await summary.click()
  await receipt.getByText("Conversation 1 total · 190 tokens").waitFor()
  await receipt.getByText("Conversation 1 total · 120 tokens").waitFor()
  await receipt.getByText("Not added again").waitFor()
  await receipt.getByText(/^Helper · Attempt 1/).waitFor()
  assert.ok(await receipt.evaluate((el) => el.scrollWidth <= el.clientWidth && el.offsetWidth <= 320), "attempts fit the compact receipt")
  await me.page.keyboard.press("Escape")
  await receipt.waitFor({ state: "hidden" })
  await main.getByRole("complementary").getByRole("button", { name: /Read the checklist/ }).click()
  const beside = main.getByRole("region", { name: "Read the checklist" }).getByRole("textbox", { name: "Reply" })
  const viewport = me.page.viewportSize()
  try {
    await me.page.setViewportSize({ width: 392, height: 686 })
    await main.getByRole("region", { name: "Read the checklist" }).getByRole("button", { name: "Token usage: 70 tokens" }).click()
    await receipt.getByText("Conversation total, not per attempt").waitFor()
    await receipt.getByText(/^Helper · Attempt 1/).waitFor()
    await until("the helper receipt did not fit the narrow window", () => receipt.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth
    }))
    await me.page.keyboard.press("Escape")
    await receipt.waitFor({ state: "hidden" })
  } finally {
    await me.page.setViewportSize(viewport)
  }
  await beside.fill("Compare it with last week")
  await beside.press("Enter")
  await until("the helper never got it", async () => (await thread(child.thread)).said.includes("me: Compare it with last week"))
  assert.ok(!(await thread(lead.thread)).said.includes("me: Compare it with last week"))
  await button("All agents").click()
  await button("Stop all").click()
  await main.getByRole("group", { name: "Stop all 2?" }).getByRole("button", { name: "Stop" }).click()
  const stopping = async (run) => (await get({ op: "read", kind: "run", id: run })).changes.find(({ object }) => object.id === run).object.stopping
  await until("the group didn't stop together", async () => await stopping(lead.run) && await stopping(child.run))
  assert.ok(!await stopping(runner.started.find((one) => one.text === "Add a test for empty notes").run))
})

test("one message goes to the tasks he picks in Create, once each, and he sees which got it", async () => {
  const placeholder = "What should we build?"
  await codes()
  for (const width of [320, 1263]) {
    await me.reopen()
    await me.page.setViewportSize({ width, height: 686 })
    await me.go("Create")
    await me.page.getByPlaceholder(placeholder).and(me.page.locator(":focus")).waitFor()
    console.log("Create initial composer focus", width)
  }
  const main = me.page.getByRole("main")
  const button = (name) => main.getByRole("button", { name, exact: true })
  const first = (await get({ op: "list", kind: "project" })).changes.map(({ object }) => object)
  const project = first.find(({ name }) => name === "Northstar").id
  const titles = ["Write the guide", "Check the links", "Draw the map", "Leave this one alone"]
  const work = titles.map((title) => ({ title, run: "run_" + randomUUID(), thread: "thr_" + randomUUID() }))
  const lead = (await get({ op: "list", kind: "thread", project })).changes.find(({ object }) => object.title === "Check the launch plan").object.id
  const { made } = await change({ op: "thread.send", thread: lead, text: "Run the launch", queue: true })
  assert.equal(made, lead)
  runner.started.length = 0
  // What the last journey stopped still takes up the Mac.
  for (const [id, { active }] of runner.runs) if (active && (await get({ op: "read", kind: "run", id })).changes.find(({ object }) => object.id === id).object.stopping) runner.report(id, { type: "state", state: "stopped" })
  const parent = await until("the launch never started", () => runner.started.find((one) => one.text === "Run the launch"))
  for (const { title, run, thread } of work) {
    const begun = { type: "runner.begin", run, thread, parent: parent.run, title }
    runner.runs.set(run, { active: true, begun, next: 1, reports: [] })
    runner.write(begun)
  }
  const [guide, links, map, alone] = work
  const heard = (text) => runner.told.filter((one) => one.text.endsWith(text)).map((one) => one.run)

  await me.page.getByRole("button", { name: /Check the launch plan/ }).first().click()
  await main.getByTitle("Who gets it").click()
  for (const { title } of [guide, links, map]) await me.page.getByRole("menuitemcheckbox", { name: title }).click()
  await me.page.keyboard.press("Escape")
  const box = main.getByRole("textbox", { name: "Message" })
  await box.fill("Call it Northstar everywhere")
  runner.report(map.run, { type: "message", text: "Drawn." }, { type: "state", state: "done" })
  await main.getByText("Won’t get it: Draw the map: done").waitFor()
  runner.over.add(links.run)
  await button("Send").click()
  const got = main.getByRole("list", { name: "Who got it" })
  await got.getByText("Got it", { exact: true }).waitFor()
  await got.getByText("Didn’t get it. That work already ended.").waitFor()
  await main.getByText("1 of 2 got it").waitFor()

  const { changes: receipts } = await get({ op: "list", kind: "instruction", project })
  const receipt = receipts.find(({ object }) => object.title === "Call it Northstar everywhere")?.object
  assert.ok(receipt, "the synthetic receipt exists before reconnect")

  await codes()
  await me.reopen()
  const page = me.page
  await page.setViewportSize({ width: 1263, height: 686 })
  await page.emulateMedia({ colorScheme: "dark" })
  const composer = page.getByPlaceholder(placeholder)
  const history = page.getByRole("button", { name: "Group messages" })
  const panel = page.getByRole("dialog", { name: "Group messages" })
  const chunks = globSync("assets/*.js", { cwd: rig.mac.home }).filter((name) => readFileSync(join(rig.mac.home, name), "utf8").includes(placeholder))
  assert.equal(chunks.length, 1, "find the lazy Create chunk in the rig build")
  const script = new URL(chunks[0], rig.url).href
  const { promise: mount, resolve: release } = Promise.withResolvers()
  let held = 0
  await page.route(script, async (route) => {
    held++
    await mount
    await route.continue()
  })
  try {
    await me.go("Create")
    for (const width of [1263, 320]) {
      if (width === 320) {
        await page.setViewportSize({ width, height: 686 })
        await page.getByRole("button", { name: "Show sidebar" }).click()
      }
      await history.waitFor()
      const trigger = await history.elementHandle()
      const trace = await trigger.evaluateHandle((el, placeholder) => {
        const dialog = () => document.getElementById(el.getAttribute("aria-controls"))
        const who = (node) => node === el ? "trigger" : node?.getAttribute?.("placeholder") === placeholder ? "composer" : dialog()?.contains(node) ? "dialog" : "other"
        const state = () => ({ width: innerWidth, active: who(document.activeElement), connected: el.isConnected, expanded: el.getAttribute("aria-expanded"), mounted: Boolean(dialog()) })
        const keys = []
        for (const type of ["keydown", "keyup"]) document.addEventListener(type, (event) => keys.push({ type, key: event.key, target: who(event.target), ...state() }), { capture: true, once: true })
        return { state, keys }
      }, placeholder)
      await trigger.focus()
      assert.deepEqual(await trace.evaluate(({ state }) => state()), { width, active: "trigger", connected: true, expanded: "false", mounted: false })
      if (width === 1263) {
        assert.equal(await composer.count(), 0, "wait to mount the composer until focus is already in Create’s sidebar")
        release()
        await composer.waitFor()
        assert.equal(held, 1, "gate the one lazy script that renders the Create composer")
      }
      await page.keyboard.press("Enter")
      const keys = await trace.evaluate(({ keys }) => keys)
      console.log("Group messages Enter", JSON.stringify({ width, receipt: receipt.id, keys }))
      assert.deepEqual(keys.map(({ type, key }) => [type, key]), [["keydown", "Enter"], ["keyup", "Enter"]])
      assert.equal(keys[0].target, "trigger", "mounting Create must not steal focus from Group messages")
      await panel.waitFor()
      const opened = await trace.evaluate(({ state }) => state())
      assert.ok(opened.connected && opened.expanded === "true" && opened.mounted)
      console.log("Group messages open", JSON.stringify(opened))
      const summary = panel.locator("summary").filter({ hasText: "Call it Northstar everywhere" })
      await summary.focus()
      await composer.focus()
      assert.ok(await summary.evaluate((el) => el === document.activeElement))
      await page.keyboard.press("Space")
      await panel.getByText("Got it", { exact: true }).waitFor()
      await panel.getByText("Didn’t get it. That work already ended.").waitFor()
      assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
      await page.keyboard.press("Escape")
      await panel.waitFor({ state: "hidden" })
      await page.waitForFunction((el) => !document.getElementById(el.getAttribute("aria-controls")), trigger)
      await history.and(page.locator(":focus")).waitFor({ state: "visible" })
      const closed = await trace.evaluate(({ state }) => state())
      assert.deepEqual(closed, { width, active: "trigger", connected: true, expanded: "false", mounted: false })
      console.log("Group messages Escape", JSON.stringify(closed))
      await trace.dispose()
      await trigger.dispose()
    }
  } finally {
    release()
    await page.unrouteAll({ behavior: "wait" })
  }
  assert.deepEqual(heard("Call it Northstar everywhere"), [guide.run])
  assert.ok((await thread(guide.thread)).said.includes("me: Call it Northstar everywhere"))
  for (const { thread: id } of [links, map, alone, { thread: lead }]) assert.ok(!(await thread(id)).said.some((line) => line.includes("Call it Northstar everywhere")))
  assert.equal((await get({ op: "read", kind: "thread", id: links.thread })).changes.filter(({ kind }) => kind === "run").length, 1, "nothing started for the one that missed it")

  await page.setViewportSize({ width: 1263, height: 686 })
  const sidebar = page.getByRole("navigation", { name: "Create" })
  await sidebar.getByRole("button", { name: /Check the launch plan/ }).first().click()
  await composer.waitFor({ state: "hidden" })
  await sidebar.getByRole("button", { name: "Find a goal" }).click()
  const search = sidebar.getByRole("textbox", { name: "Find a goal" })
  await search.and(page.locator(":focus")).waitFor()
  await page.keyboard.press("Meta+n")
  await composer.and(page.locator(":focus")).waitFor()
  const draft = await composer.inputValue()
  await page.keyboard.insertText("x")
  assert.equal(await composer.inputValue(), draft + "x")
  assert.equal(await search.inputValue(), "")
  await page.keyboard.press("Backspace")
  assert.equal(await composer.inputValue(), draft)
  console.log("Create New goal shortcut focus", 1263)

  async function pressAndTrace(key) {
    const trace = await page.evaluateHandle(() => {
      const hit = []
      document.addEventListener("keydown", ({ target, key }) => {
        hit.push({ key, target: target.getAttribute("aria-label") ?? target.localName })
      }, { capture: true, once: true })
      return hit
    })
    await page.keyboard.press(key)
    const hit = await trace.jsonValue()
    await trace.dispose()
    return hit
  }

  const create = page.getByRole("main")
  await create.locator("[data-box]").filter({ has: composer }).getByRole("button", { name: /^(Northstar|Project|notes-api)$/ }).click()
  await page.getByRole("option", { name: "New project" }).click()
  const projectName = create.getByRole("textbox", { name: "Project name" })
  await projectName.and(page.locator(":focus")).waitFor()
  const oldName = await projectName.inputValue()
  await page.keyboard.press("Meta+n")
  const projectKey = await pressAndTrace("y")
  const projectValue = await projectName.inputValue()
  console.log("Create New goal with inline project", JSON.stringify({ keydown: projectKey, before: oldName, value: projectValue }))

  await sidebar.getByRole("button", { name: /Check the launch plan/ }).first().click()
  await projectName.waitFor({ state: "hidden" })
  await search.click()
  await search.and(page.locator(":focus")).waitFor()
  await page.keyboard.press("Meta+[")
  await composer.waitFor()
  const backKey = await pressAndTrace("z")
  const searchValue = await search.inputValue()
  const backDraft = await composer.inputValue()
  console.log("Create Back from goal after inline project", JSON.stringify({ keydown: backKey, search: searchValue, composer: backDraft }))

  assert.deepEqual(projectKey, [{ key: "y", target: "Project name" }])
  assert.equal(projectValue, oldName + "y")
  assert.deepEqual(backKey, [{ key: "z", target: "Find a goal" }])
  assert.equal(searchValue, "z")
  assert.equal(backDraft, draft)
})

test("Create keeps the selected helper and its draft while sizing the panes, including a narrow window", async () => {
  const write = runner.write
  runner.write = (message) => write(message.type === "runner.hello" ? { ...message, files: true } : message)
  runner.hello()
  const title = "Check translated headings for Aleksandra Wiśniewska-Kowalczyk in the international launch guide"
  const lead = runner.started.find((one) => one.text === "Run the launch")
  const child = { run: "run_" + randomUUID(), thread: "thr_" + randomUUID() }
  runner.runs.set(child.run, { active: true, next: 1, reports: [] })
  runner.write({ type: "runner.begin", ...child, parent: lead.run, title })
  runner.report(child.run, { type: "state", state: "running" })
  await until("the helper never joined", async () => JSON.stringify(await get({ op: "open" })).includes(child.thread))
  const who = await person(rig, { width: 1263, height: 686, dark: true })
  try {
    const pane = (name) => who.page.getByRole("separator", { name, exact: true })
    const button = (name) => who.page.getByRole("button", { name, exact: true })
    const width = (name) => pane(name).evaluate((line) => line.parentElement.clientWidth)
    const open = async () => {
      await who.go("Create")
      await who.page.getByRole("navigation", { name: "Create" }).getByRole("button", { name: /Check the launch plan/ }).first().click()
      await who.page.getByRole("complementary", { name: "Team" }).getByRole("button", { name: /international launch guide/ }).click()
      const reply = who.page.getByRole("region", { name: title }).getByRole("textbox", { name: "Reply" })
      await reply.waitFor()
      await button("Show details").click()
      return reply
    }
    const reply = await open()
    const draft = "Keep the original names in the heading."
    await reply.fill(draft)
    assert.equal(await width("Goals"), 236)
    const original = await width("Details")
    const edge = await pane("Goals").boundingBox()
    await who.page.mouse.move(edge.x + edge.width / 2, edge.y + 80)
    await who.page.mouse.down()
    await who.page.mouse.move(edge.x + edge.width / 2 + 48, edge.y + 80)
    await who.page.mouse.up()
    assert.equal(await width("Goals"), 284)
    await pane("Details").press("End")
    assert.equal(await reply.evaluate((el) => el.closest("section").clientWidth), 340)
    await pane("Details").press("Home")
    assert.equal(await width("Details"), 300)
    await button("Hide details").click()
    await button("Show details").click()
    await button("Hide sidebar").click()
    await button("Show sidebar").click()
    assert.equal(await width("Goals"), 284)
    await pane("Details").press("ArrowLeft")
    assert.equal(await width("Details"), 308)
    await who.page.setViewportSize({ width: 392, height: 686 })
    await pane("Details").waitFor({ state: "hidden" })
    assert.equal(await reply.inputValue(), draft)
    const log = who.page.getByRole("log", { name: "Conversation" })
    assert.ok((await log.boundingBox()).height > 40)
    assert.ok(await button("Send").evaluate((el) => {
      const bounds = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))
    }))
    await who.reopen()
    const again = await open()
    assert.equal(await width("Goals"), 284)
    assert.equal(await width("Details"), 308)
    assert.equal(await again.inputValue(), draft)
    await pane("Goals").dblclick()
    await pane("Details").press("Enter")
    assert.equal(await width("Goals"), 236)
    assert.equal(await width("Details"), original)

    const draftLines = Array.from({ length: 10 }, (_, i) => "Check heading " + (i + 1)).join("\n")
    await again.fill(draftLines)
    await who.page.getByRole("region", { name: title }).locator('input[type="file"]').setInputFiles(Array.from({ length: 4 }, (_, i) => ({
      name: "Chapter " + (i + 1) + ".pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% synthetic\n%%EOF"),
    })))
    await button("Remove Chapter 4.pdf").waitFor()
    const reachable = (control) => control.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
    })
    const size = async (width) => {
      await who.page.setViewportSize({ width, height: 686 })
      await pane("Details").waitFor({ state: width >= 948 ? "visible" : "hidden" })
    }
    for (const w of [1263, 948, 947, 392, 1263]) {
      await size(w)
      assert.ok(await button("Send").isEnabled(), "Send disabled at " + w)
      assert.ok(await reachable(button("Send")), "Send covered at " + w)
      assert.ok(await reachable(again), "Reply covered at " + w)
      assert.equal(await again.inputValue(), draftLines)
      assert.ok(await again.evaluate((el) => el.clientHeight >= 32 && el.scrollHeight > el.clientHeight))
      await again.press("Control+Home")
      await again.press("Control+End")
      await until("Reply did not scroll at " + w, () => again.evaluate((el) => el.scrollTop > 0))
      await again.press("Tab")
      assert.ok(await button("Add pictures or files").evaluate((el) => el === document.activeElement))
    }
    const needed = who.page.getByRole("region", { name: "Needs you" })
    const consent = (name) => needed.getByRole("button", { name, exact: true })
    const ask = (key) => runner.report(child.run, { type: "request", key, kind: "approval", title: "Check the headings?", yes: "Check headings" })
    const request = async (key) => (await get({ op: "list", kind: "request" })).changes.find(({ object }) => object.id === child.run + ":" + key)?.object
    const tap = async (control) => {
      await needed.locator("[inert]").waitFor({ state: "detached" })
      await control.scrollIntoViewIfNeeded()
      assert.ok(await reachable(control))
      await control.click()
    }
    runner.codex = "limited"
    runner.hello()
    const locked = who.page.getByRole("region", { name: title }).getByText(/Check Usage in ChatGPT/)
    await locked.waitFor()
    const count = runner.started.length
    for (const w of [1263, 948, 947, 392]) {
      await size(w)
      await locked.scrollIntoViewIfNeeded()
      assert.ok(await reachable(locked))
      assert.ok(await button("Send").isDisabled())
      assert.ok(await button("When done").isDisabled())
      assert.ok(await button("Stop").isEnabled())
      await button("Stop").scrollIntoViewIfNeeded()
      assert.ok(await reachable(button("Stop")))
      await again.press("Enter")
      assert.equal(await again.inputValue(), draftLines)
    }
    ask("decline")
    await consent("Not now").waitFor()
    assert.equal((await change({ op: "request.answer", request: child.run + ":decline", yes: true })).code, "refused")
    await tap(consent("Not now"))
    await until("a decline must still work", async () => (await request("decline"))?.state === "declined")
    assert.equal(runner.started.length, count)
    assert.equal(runner.told.some((one) => one.run === child.run && one.text.includes("Check heading 1")), false)
    await size(1263)
    runner.codex = "managed"
    runner.hello()
    await locked.waitFor({ state: "hidden" })
    ask("allow")
    await consent("Check headings").waitFor()
    await tap(consent("Check headings"))
    await until("the Mac never got approval", async () => (await request("allow"))?.state === "approved")
    assert.equal(await again.inputValue(), draftLines)
    assert.ok(await button("Send").isEnabled())
    await pane("Details").press("End")
    assert.equal(await width("Details"), 615)
    await size(1100)
    assert.equal(await width("Details"), 452)
    await pane("Details").press("ArrowLeft")
    await size(1263)
    assert.equal(await width("Details"), 615)
    await who.reopen()
    const restored = await open()
    assert.equal(await width("Details"), 615)
    assert.equal(await restored.inputValue(), draftLines)
    assert.ok(await reachable(button("Send")))
  } finally { runner.write = write; await who.close() }
})

test("a task shows an unconfirmed file removal after reopening until the computer replies", async () => {
  const who = await person(rig, { width: 1263, height: 686, dark: true })
  const { write, hear, take, codex } = runner
  const file = "fil_" + randomUUID(), read = randomUUID(), title = "Review the sample guide"
  let received, order
  runner.write = (message) => write(message.type === "runner.hello" ? { ...message, files: true, parallel: 16 } : message)
  runner.hear = (message) => {
    if (message.type === "runner.file" && message.read === read) received = message.data
    else hear.call(runner, message)
  }
  runner.take = (command) => {
    if (command.op === "forget" && command.files.includes(file)) order = command
    else take.call(runner, command)
  }
  try {
    runner.hello()
    const mac = await until("no file-capable computer", async () => (await get({ op: "open" })).changes.find(({ kind, object }) => kind === "runner" && object.kind === "mac" && object.files && object.parallel === 16)?.object)
    const project = (await get({ op: "list", kind: "project" })).changes.find(({ object }) => object.name === "Northstar").object.id
    const data = Buffer.from("Sample")
    await change({ op: "file.put", file, name: "Guide.txt", type: "text/plain", size: data.length, at: 0, data: data.toString("base64") })
    const { made } = await change({ op: "thread.create", title, text: title, files: [file], runner: mac.id, project })
    const start = await until("task not started", () => runner.started.find((one) => one.thread === made))
    runner.write({ type: "runner.read", read, file, run: start.run, offset: 0 })
    await until("task did not read the attachment", () => received)
    const starts = runner.started.length, messages = runner.told.length
    runner.codex = "limited"
    runner.hello()
    await until("the Mac did not report its limit", async () => (await get({ op: "open" })).changes.some(({ kind, object }) => kind === "runner" && object.id === mac.id && object.codex === "limited"))
    const open = async () => {
      await who.go("Create")
      await who.page.getByRole("navigation", { name: "Create" }).getByRole("button", { name: /Review the sample guide/ }).first().click()
    }
    const press = (name) => who.page.getByRole("button", { name, exact: true }).click()
    const notice = () => who.page.getByText(/You removed a file from Remy\. A computer hasn’t confirmed removal/)
    await open()
    await press("Open Guide.txt")
    await who.page.getByRole("dialog").getByText("Sample", { exact: true }).waitFor()
    await press("Remove file")
    await who.page.setViewportSize({ width: 320, height: 686 })
    await press("Remove")
    await until("no removal order", () => order)
    runner.write({ type: "runner.accept", command: order.command, error: "Unconfirmed" })
    await notice().waitFor()
    await who.reopen()
    await open()
    await notice().waitFor()
    for (const width of [1263, 320]) {
      await who.page.setViewportSize({ width, height: 686 })
      assert.equal(await notice().count(), 1)
      assert.ok(await notice().evaluate((el) => {
        const box = el.getBoundingClientRect()
        return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
      }))
    }
    runner.write({ type: "runner.accept", command: order.command })
    await who.page.getByText("You removed a file from Remy", { exact: true }).waitFor()
    assert.equal(await notice().count(), 0)
    assert.equal(runner.started.length, starts)
    assert.equal(runner.told.length, messages)
  } finally { Object.assign(runner, { write, hear, take, codex }); runner.hello(); await who.close() }
})

test("Create shows a local queue and sends only a review of the selected turns", () => waitingOnMac(false))
test("Create keeps the local queue until a replacement model and Retry are chosen separately", () => waitingOnMac(true))

async function waitingOnMac(replace) {
  const who = await person(rig, { width: 1263, height: 686, dark: true })
  const { page } = who
  const { write, codex } = runner
  runner.write = (message) => write(message.type === "runner.hello" ? { ...message, queue_review: true, parallel: 17 } : message)
  try {
    runner.codex = "managed"
    runner.hello()
    const mac = await until("no connected Mac", async () => (await get({ op: "open" })).changes.find(({ kind, object }) => kind === "runner" && object.kind === "mac" && object.online && object.parallel === 17)?.object)
    const project = (await get({ op: "list", kind: "project" })).changes.find(({ object }) => object.folders.some((f) => f.runner === mac.id && f.folder === mac.folders[0].folder)).object.id
    const title = replace ? "Check the sample model" : "Inspect the sample build"
    const { made } = await change({ op: "thread.create", runner: mac.id, project, title, text: title })
    const start = await until("no test task", () => runner.started.find((one) => one.thread === made))
    runner.report(start.run, { type: "workspace", id: start.run }, { type: "state", state: "done" })
    await until("no workspace", async () => (await thread(made)).workspace)
    await who.go("Create")
    await page.getByRole("navigation", { name: "Create" }).getByRole("button", { name: replace ? /Check the sample model/ : /Inspect the sample build/ }).first().click()
    const held = "Mac-only message\n\n" + "LongLabel".repeat(28)
    const turn = randomUUID(), next = randomUUID()
    const from = rig.mac.pageFrames.length
    await page.evaluate(({ made, held, turn, next, replace }) => {
      const detail = { revision: 1000, harness: true, codex: "ready", claude: "unavailable", modes: [], folders: [],
        ...(replace && { models: [{ id: "b", name: "New model " + "LongName".repeat(24), efforts: [] }] }),
        threads: [{ core: made, ...(replace && { model: "m" }), id: "local", folderId: "f1", branch: "feature", title: "Reader", status: "failed", steps: [],
          queue: [{ turnId: "third", text: "Discard this." }, { turnId: "local-handle", reviewTurn: turn, text: held }, { turnId: next, text: "And this." }] }] }
      window.holdAgain = (again) => {
        const task = detail.threads[0]
        const update = change => window.dispatchEvent(new CustomEvent("remy:code-update", {
          detail: structuredClone({ since: detail.revision++, revision: detail.revision, ...change }),
        }))
        task.model = "b"
        task.queue[0] = { turnId: again, text: held }
        update({ threads: [{ id: task.id, model: task.model, queue: task.queue }] })
        detail.models = [{ id: "m", name: "Original model", efforts: [] }]
        update({ models: detail.models, defaultModel: "m" })
      }
      window.discarded = []
      window.webkit.messageHandlers.remyCode = { postMessage: async ({ command }) => {
        if (command.type === "unqueue") {
          window.discarded.push(command)
          detail.threads[0].queue = detail.threads[0].queue.filter((item) => item.turnId !== command.turnId)
          detail.revision++
        }
        return structuredClone(detail)
      } }
      window.dispatchEvent(new Event("remy:code-ready"))
    }, { made, held, turn, next, replace })
    const review = page.getByRole("region", { name: "Waiting messages" })
    await review.waitFor()
    const all = review.getByRole("button", { name: "Retry all 3 messages" })
    await all.waitFor()
    const pick = review.getByRole("combobox", { name: "Model for retry" })
    if (replace) {
      assert.ok(await all.isDisabled())
      await pick.selectOption("b")
      assert.equal(await all.isDisabled(), false)
    }
    await review.getByRole("listitem").filter({ hasText: "Discard this." }).getByRole("button", { name: "Discard" }).click()
    const retry = review.getByRole("button", { name: "Retry all 2 messages" })
    await retry.waitFor()
    if (replace) {
      assert.equal(await pick.inputValue(), "")
      assert.ok(await retry.isDisabled())
      await pick.selectOption("b")
      assert.equal(await pick.inputValue(), "b")
      assert.equal(rig.mac.pageFrames.slice(from).filter(({ message }) => message.command?.op === "thread.retry").length, 0)
    }
    assert.deepEqual(await page.evaluate(() => window.discarded), [{ type: "unqueue", threadId: "local", turnId: "third" }])
    const box = page.getByRole("main").locator("textarea:visible").last()
    await box.fill("What happened?")
    await box.press("Enter")
    assert.equal(await box.inputValue(), "What happened?")
    assert.equal(await review.getByRole("button", { name: "Discard" }).count(), 2)
    assert.deepEqual(await review.locator("li span").allTextContents(), [held, "And this."])
    for (const width of [1263, 320]) {
      await page.setViewportSize({ width, height: 686 })
      if (replace) await pick.click({ trial: true })
      await retry.scrollIntoViewIfNeeded()
      assert.ok(await review.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return r.left >= 0 && r.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1
      }))
      await retry.click({ trial: true })
      console.log("Create local review and discard controls fit", width)
    }
    assert.equal(runner.started.filter((one) => one.thread === made).length, 1)
    await retry.click()
    const sent = await until("no confirmed review", () => runner.started.find((one) => one.thread === made && one.run !== start.run))
    const reviewId = createHash("sha256").update(JSON.stringify([turn, next])).digest("hex")
    assert.deepEqual([sent.review, sent.text, sent.workspace.id], [reviewId, "", start.run])
    assert.equal(await box.inputValue(), "What happened?")
    const commands = rig.mac.pageFrames.slice(from).flatMap(({ message }) => ["thread.send", "thread.retry"].includes(message.command?.op) ? [message.command] : [])
    if (replace) {
      assert.deepEqual(commands, [{ op: "thread.retry", thread: made, review: reviewId, model: "b" }])
      assert.equal(sent.model, "b")
      console.log("Create model choice reset after discard; only Retry sent the model and ordered review")
    } else assert.deepEqual(commands, [{ op: "thread.retry", thread: made, review: reviewId }])
    if (!replace) return runner.report(sent.run, { type: "state", state: "done" })
    const reason = "The selected model is no longer available."
    runner.report(sent.run, { type: "state", state: "failed", reason })
    const again = randomUUID()
    await page.evaluate(id => window.holdAgain(id), again)
    await review.getByText(/b is unavailable/).waitFor()
    const failure = page.getByRole("log", { name: "Conversation" }).getByText(reason, { exact: true })
    await until("first retry failure and enabled replacement list never appeared", async () => await failure.isVisible() && await pick.isEnabled())
    assert.equal(await pick.inputValue(), "")
    assert.ok(await retry.isDisabled())
    assert.deepEqual(await review.locator("li span").allTextContents(), [held, "And this."])
    assert.deepEqual(await pick.locator("option").allTextContents(), ["Choose a model", "Original model"])
    await pick.click()
    await pick.selectOption("m")
    assert.equal(await pick.inputValue(), "m")
    const presses = () => rig.mac.pageFrames.slice(from).flatMap(({ message }) => ["thread.send", "thread.retry"].includes(message.command?.op) ? [message.command] : [])
    assert.deepEqual(presses(), commands)
    assert.equal(runner.started.filter(one => one.thread === made).length, 2)
    await retry.click()
    const last = await until("no second reviewed retry", () => runner.started.find(one => one.thread === made && one.run !== start.run && one.run !== sent.run))
    const changed = createHash("sha256").update(JSON.stringify([again, next])).digest("hex")
    assert.deepEqual(presses(), [...commands, { op: "thread.retry", thread: made, review: changed, model: "m" }])
    assert.deepEqual([last.model, last.review, last.text, last.workspace.id], ["m", changed, "", start.run])
    assert.deepEqual(runner.started.filter(one => one.thread === made), [start, sent, last])
    assert.equal(await box.inputValue(), "What happened?")
    runner.report(last.run, { type: "state", state: "done" })
    console.log("Create second hold showed b missing, m unselected; only a fresh choice and Retry sent the new review on the same workspace")
  } finally { Object.assign(runner, { write, codex }); runner.hello(); await who.close() }
}

test("Create stops only reviewed runs and their helpers with the keyboard", async () => {
  await codes()
  const who = await person(rig, { width: 1263, height: 686, dark: true })
  const { page } = who
  const titles = ["Inspect the migration", "Write the rollback guide", "Keep checking the index"]
  const [a, b, other] = titles.map((title) => runner.begin(title, title))
  const child = { type: "runner.begin", parent: a.run, run: "run_" + randomUUID(), thread: "thr_" + randomUUID(), title: "Check northstar-production-migration-compatibility.md" }
  runner.runs.set(child.run, { active: true, begun: child, next: 1, reports: [] })
  runner.write(child)
  const stops = []
  const take = runner.take
  runner.take = (command) => {
    take.call(runner, command)
    if (command.op === "stop") stops.push(command.run)
  }
  try {
    const all = [a, b, other, child]
    for (const { run } of all) runner.report(run, { type: "state", state: "running" })
    await until("the workers never arrived", async () => {
      const active = (await get({ op: "open" })).changes.filter(({ kind, object }) => kind === "run" && object.state === "running")
      return all.every(({ run }) => active.some(({ object }) => object.id === run))
    })
    await who.go("Create")
    await page.getByRole("button", { name: /Inspect the migration/ }).first().click()
    const trigger = page.getByRole("button", { name: "Stop several" })
    const picker = page.getByRole("dialog", { name: "Choose workers to stop" })
    const review = page.getByRole("dialog", { name: "Stop 3 workers?" })
    const confirm = review.getByRole("button", { name: "Stop 3 workers", exact: true })
    const from = rig.mac.pageFrames.length
    const commands = () => rig.mac.pageFrames.slice(from).flatMap(({ message }) => message.type === "core.change" ? [message.command] : [])
    for (const width of [1263, 320]) {
      if (width === 320) {
        await page.setViewportSize({ width, height: 686 })
        await page.getByRole("button", { name: "Show sidebar" }).click()
      }
      await trigger.press("Enter")
      for (const title of titles.slice(0, 2)) await picker.getByRole("checkbox", { name: new RegExp(title) }).press("Space")
      await picker.getByRole("button", { name: "Review selection" }).press("Enter")
      await review.getByText(/Included helper/).waitFor()
      assert.match(await review.innerText(), /northstar-production-migration-compatibility/)
      assert.doesNotMatch(await review.innerText(), /Keep checking the index/)
      await confirm.click({ trial: true })
      assert.ok(await review.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1 && rect.bottom <= innerHeight
      }))
      assert.deepEqual(commands(), [])
      console.log("Reviewed two workers and one helper", width)
      if (width === 1263) {
        await page.keyboard.press("Escape")
        await review.waitFor({ state: "hidden" })
        await trigger.and(page.locator(":focus")).waitFor()
      }
    }
    await confirm.press("Enter")
    await until("missing Stop orders", () => stops.length === 3)
    const expected = [a.run, b.run, child.run].sort()
    assert.deepEqual(stops.sort(), expected)
    assert.deepEqual(commands().map(({ op }) => op), ["run.stop"])
    assert.deepEqual(commands()[0].scope.map(({ id }) => id).sort(), expected)
    for (const run of stops) runner.report(run, { type: "state", state: "stopped" })
    await page.getByRole("dialog", { name: "Stop results" }).getByText("All confirmed.").waitFor()
    assert.equal((await thread(other.thread)).state, "running")
    console.log("Picked Stop confirmed; unpicked worker still running")
  } finally {
    runner.take = take
    for (const { run } of [a, b, child, other]) if (runner.runs.get(run).active) runner.report(run, { type: "state", state: "done" })
    await who.close()
  }
})
