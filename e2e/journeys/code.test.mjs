import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { after, before, beforeEach, describe, test } from "node:test"
import { person } from "../lib/person.mjs"
import { buildHome, startRig } from "../rig.mjs"

const home = process.env.REMY_RIG_NO_BUILD ? undefined : buildHome()
const DONE = /^(Completed|Failed|Interrupted)$/m
const ACTIVE = /^(Starting|Running|Needs you|Stopping)$/m
const ANSWER = /is a small HTTP service that stores short notes/

/** Someone at the Code page of a rig, with the project its folder panel returns. */
async function coder(code) {
  const rig = await startRig({ home, connected: ["gmail", "linear"], code })
  const me = await person(rig)
  me.context.setDefaultTimeout(8_000)
  const task = () => me.page.getByRole("region", { name: "Coding task" })
  const box = () => task().getByRole("textbox", { name: "Task" })
  const list = () => me.page.getByRole("navigation", { name: "Projects" })
  const text = () => task().innerText()
  const until = async (what, look, limit = 20_000) => {
    for (const started = Date.now(); Date.now() - started < limit; await me.page.waitForTimeout(50)) if (await look()) return
    assert.fail(what + " did not happen within " + limit / 1000 + " s. Code showed:\n" + await text().catch(() => "nothing"))
  }
  const it = {
    rig, me, task, box, list, text, until,
    async open() { await me.go("Code"); await until("Codex getting ready", async () => /^Codex$(?!\n+(Starting…|Unavailable))/m.test(await text())) },
    async choose(folder = rig.panel.folder) { rig.panel.folder = folder; await me.page.getByRole("button", { name: "Choose folder" }).first().click(); await me.page.waitForTimeout(1500) },
    async newTask() { const panel = me.page.getByRole("button", { name: "Back to task" }); if (await panel.count()) await panel.click(); await list().getByRole("button", { name: "New task in notes-api" }).first().click() },
    async send(words) { await box().fill(words); await box().press("Enter"); await until("“" + words + "” starting", async () => ACTIVE.test(await text())) },
    async finish(limit) { await until("The task ending", async () => DONE.test(await text()), limit) },
    async ask(words) { await it.send(words); await it.finish(); return text() },
    async writing() { await until("Codex starting its answer", async () => /Putting the answer together/.test((await text()).split("\nYou\n").at(-1))) },
    async editing() {
      await me.page.getByRole("button", { name: "Folder permissions" }).click()
      await me.page.getByRole("button", { name: /^Edit & run/ }).click()
      await until("Edit mode", async () => /Edit & run local checks/.test(await text()))
    },
    async quiet() {
      for (let tries = 0; tries < 5 && await me.page.getByRole("dialog").count(); tries++) await me.page.keyboard.press("Escape")
      if (!await task().count()) await it.open()
      const running = list().getByRole("button", { name: /, (Starting|Running|Needs you)$/ })
      while (await running.count()) { await running.first().click(); await task().getByRole("button", { name: "Stop" }).click(); await it.finish() }
    },
    async quit() { await me?.close(); await rig.stop() },
  }
  return it
}

describe("Code, signed in", () => {
  let c
  before(async () => { c = await coder({ signedIn: true, slowSeconds: 5 }); await c.open(); await c.choose() })
  beforeEach(() => c.quiet())
  after(() => c?.quit())

  test("a question about a project gets an answer from its files", async () => {
    assert.match(await c.ask("What does this project do?"), ANSWER)
  })

  test("a task keeps going while he looks at Home, and is there when he comes back", async () => {
    await c.newTask()
    await c.send("Explain every file slowly")
    await c.me.go("Home")
    await c.me.page.getByRole("button", { name: /^Explain every file slowly, notes-api · Running/ }).click()
    await c.finish()
    assert.match(await c.text(), ANSWER)
  })

  test("Stop ends a task and a follow-up carries on from it", async () => {
    await c.newTask()
    await c.send("Explain the store slowly")
    await c.writing()
    await c.task().getByRole("button", { name: "Stop" }).click()
    await c.until("Stop", async () => /^Interrupted$/m.test(await c.text()), 5_000)
    await c.send("Shorter, please")
    await c.finish()
    assert.match(await c.text(), /Earlier you asked: "Explain the store slowly"/)
  })

  test("unsent words are still there after a look at the Inbox", async () => {
    await c.newTask()
    await c.box().fill("Half a thought about the store")
    await c.me.go("Inbox")
    await c.me.go("Code")
    assert.equal(await c.box().inputValue(), "Half a thought about the store")
    await c.box().fill("")
  })

  test("Use in Code brings a message from Chat over, ready to send", async () => {
    await c.me.go("Chat")
    await c.me.ask("Fix the webhook retry in the billing repo")
    await c.me.page.getByRole("button", { name: "Use in Code" }).first().click()
    assert.equal(await c.box().inputValue(), "Fix the webhook retry in the billing repo")
    await c.box().fill("")
  })

  test("when Codex dies the task says so, and a follow-up works", async () => {
    await c.newTask()
    await c.send("Explain the router slowly")
    await c.writing()
    await c.rig.mac.code.kill("codex")
    await c.finish()
    assert.match(await c.text(), /Codex failed/)
    assert.match(await c.ask("Try again"), ANSWER)
  })

  test("the answer appears as Codex writes it", { todo: "nothing shows until the whole answer is finished" }, async () => {
    await c.newTask()
    await c.send("Explain every file slowly")
    await c.writing()
    await c.until("Part of the answer showing", async () => ANSWER.test(await c.text()), 3_500)
    assert.match(await c.text(), /^Running$/m)
  })

  test("the answer's formatting is drawn", { todo: "Markdown shows as raw ** and backticks" }, async () => {
    await c.newTask()
    assert.doesNotMatch(await c.ask("What does this project do?"), /\*\*notes-api\*\*/)
  })

  test("a command's output can be read", { todo: "only the command is shown, never what it printed" }, async () => {
    await c.newTask()
    await c.ask("What does this project do?")
    await c.task().getByText(/cat 'README.md'/).first().click()
    await c.until("The README's text showing", async () => /The server listens on port 4000/.test(await c.text()), 1_000)
  })

  test("Codex's question can be answered", { todo: "a question can only be declined" }, async () => {
    await c.newTask()
    await c.send("Ask me one question, then plan the search route")
    await c.until("The question", async () => /Should I keep this small/.test(await c.text()))
    await c.task().getByText("Keep it small").first().click({ timeout: 1_000 })
    await c.finish()
    assert.match(await c.text(), /You chose: Keep it small/)
  })

  test("Home says a waiting question is a question", { todo: "Home calls it “Review edit”" }, async () => {
    await c.newTask()
    await c.send("Ask me one question, then plan the tests")
    await c.until("The question", async () => /Should I keep this small/.test(await c.text()))
    await c.me.go("Home")
    const row = c.me.page.getByRole("button", { name: /^Ask me one question, then plan the tests, / })
    await row.waitFor()
    assert.match((await row.getAttribute("aria-label")).split("notes-api").at(-1), /question/i)
  })

  test("he can add something while Codex works", { todo: "the text box disappears until the task ends" }, async () => {
    await c.newTask()
    await c.send("Explain every file slowly")
    await c.writing()
    assert.equal(await c.box().count(), 1, "there is no text box while a task runs")
    await c.box().fill("Mention the tests too")
    await c.box().press("Enter")
    await c.finish()
    assert.match(await c.text(), /Mention the tests too/)
  })

  test("a second task can run in the same project", { todo: "one task at a time per project" }, async () => {
    await c.newTask()
    await c.send("Explain every file slowly")
    await c.newTask()
    await c.box().fill("What is in the docs?")
    await c.until("Send being offered", () => c.task().getByRole("button", { name: "Send" }).isEnabled(), 1_000)
    await c.send("What is in the docs?")
    assert.equal(await c.list().getByRole("button", { name: /, (Starting|Running)$/ }).count(), 2)
  })

  test("Code can change files when he asks", { todo: "editing is switched off in the app" }, async () => {
    await c.newTask()
    await c.me.page.getByRole("button", { name: "Folder permissions" }).click()
    assert.equal(await c.me.page.getByRole("button", { name: /^Edit & run/ }).isEnabled(), true)
  })

  test("a long paste is sent, or refused with the reason", { todo: "over 32 KB Code says “Offline” and “Unavailable”" }, async () => {
    await c.newTask()
    await c.box().fill("Summarise this log:\n" + "12:00:01 retry failed with code 503\n".repeat(1200))
    await c.box().press("Enter")
    await c.me.page.waitForTimeout(1500)
    const shown = await c.text()
    const refresh = c.task().getByRole("button", { name: "Refresh" })
    if (await refresh.count()) await refresh.click()
    await c.box().fill("").catch(() => {})
    assert.doesNotMatch(shown, /^(Offline|Unavailable)$/m)
  })

  test("search finds a coding task", { todo: "search only offers to ask Remy" }, async () => {
    await c.newTask()
    await c.ask("Describe the file store")
    await c.me.page.getByRole("button", { name: /^Search/ }).first().click()
    await c.me.page.keyboard.type("Describe the file store")
    await c.me.page.waitForTimeout(1_000)
    const found = await c.me.page.getByRole("option").allInnerTexts()
    assert.ok(found.some((one) => one.includes("Describe the file store") && !one.includes("Ask Remy")), "search offered: " + found.join(" | "))
  })

  test("Activity lists what Codex did", { todo: "coding tasks never reach Activity" }, async () => {
    await c.newTask()
    await c.ask("Describe the health route")
    await c.me.go("Activity")
    await c.me.sees("Describe the health route", 2_000)
  })

  test("Chat knows about his coding tasks", { todo: "nothing about Code is sent with a chat request" }, async () => {
    await c.newTask()
    await c.ask("Describe the router")
    await c.me.go("Chat")
    await c.me.ask("Is my coding work done?")
    assert.match(JSON.stringify(c.rig.model.requests.at(-1).body), /Describe the router/)
  })

  test("a Linear issue can be started in Code", { todo: "an issue offers Complete, Ask Remy about this and Open in Linear" }, async () => {
    await c.me.go("Tasks")
    await c.me.page.getByText("Upcoming", { exact: true }).click()
    await c.me.page.getByText("Webhook retry fires twice when Stripe is slow").first().click({ force: true })
    await c.me.page.getByRole("dialog").waitFor()
    assert.ok(await c.me.page.getByRole("dialog").getByRole("button", { name: /code/i }).count(), "the issue offers: " + (await c.me.page.getByRole("dialog").getByRole("button").allInnerTexts()).join(", "))
  })

  for (const [kind, what] of Object.entries({
    worktree: "a linked worktree", detached: "a checkout with no branch", husky: "a project with Husky hooks", lfs: "a project with Git LFS",
    gh: "a project the GitHub CLI has used", "vscode-merge-base": "a project VS Code has used", submodule: "a project with a submodule", symlink: "a project with a symlink",
  })) test("he can work in " + what, { todo: "Can’t verify the project or working copy." }, async () => {
    const { makeRepo } = await import("../code/index.mjs")
    await c.choose(makeRepo(join(c.rig.dir, "kinds", kind), kind).path)
    const project = c.list().getByRole("button", { name: kind, exact: true })
    assert.equal(await project.count(), 1, "refused: " + (await c.me.page.getByRole("alert").allInnerTexts()).join(" "))
    await project.click()
    await c.box().fill("What does this project do?")
    await c.box().press("Enter")
    await c.finish()
    assert.match(await c.text(), ANSWER)
  })

  test("a folder that can't be used says why", async () => {
    const plain = join(c.rig.dir, "plain")
    mkdirSync(plain)
    await c.choose(plain)
    assert.match((await c.me.page.getByRole("alert").allInnerTexts()).join(" "), /“plain” isn’t a Git project/)
  })

  test("the first message goes out even while Codex is still starting", { todo: "Enter does nothing until Codex is ready, and nothing says so" }, async () => {
    await c.rig.restart()
    await c.me.reopen()
    await c.me.go("Code")
    await c.newTask()
    assert.match(await c.text(), /Starting…/)
    await c.box().fill("What does this project do?")
    await c.box().press("Enter")
    await c.until("The message going out", async () => ACTIVE.test(await c.text()) || DONE.test(await c.text()), 15_000)
  })

  test("quitting and opening again keeps each task's name and conversation", { todo: "tasks come back as “Task · 1A2B3C4D” with no conversation" }, async () => {
    await c.newTask()
    await c.ask("Describe the seed script")
    await c.rig.restart()
    await c.me.reopen()
    await c.open()
    await c.list().getByRole("button", { name: /^Describe the seed script/ }).click({ timeout: 2_000 })
    assert.match(await c.text(), ANSWER)
  })

  test("a task Remy crashed in can be picked up again", { todo: "it is locked: “Exit not confirmed. This copy can’t be reused.”" }, async () => {
    await c.newTask()
    await c.send("Explain the config slowly")
    await c.writing()
    await c.rig.mac.code.kill("bridge")
    await c.rig.restart()
    await c.me.reopen()
    await c.open()
    await c.list().getByRole("button", { name: /, Interrupted$/ }).first().click()
    await c.box().fill("Continue")
    await c.box().press("Enter")
    await c.until("The follow-up finishing", async () => /^Completed$/m.test(await c.text()), 8_000)
  })

  test("nothing in the page broke", () => assert.deepEqual(c.me.errors, []))
})

describe("Code, with editing on", () => {
  let c
  before(async () => { c = await coder({ signedIn: true, editing: true, slowSeconds: 5 }); await c.open(); await c.choose(); await c.editing() })
  beforeEach(() => c.quiet())
  after(() => c?.quit())
  const changes = () => c.me.page.getByRole("complementary", { name: "Changes" })

  test("turning on editing asks first and names the project", () => {
    assert.equal(c.rig.panel.asked.length, 1)
    assert.match(c.rig.panel.asked[0], /Allow edits.*projects\/notes-api\?/)
  })

  test("a change can be read as a diff, and his own folder is untouched", async () => {
    await c.ask("Fix src/store/file.ts so two writes at once keep both notes")
    await c.me.page.getByRole("button", { name: "Changes", exact: true }).click()
    await c.me.page.getByRole("button", { name: "Compare working copy" }).click()
    await c.until("The diff", async () => /src\/store\/file\.ts/.test(await changes().innerText()))
    assert.equal(execFileSync("git", ["status", "--short"], { cwd: c.rig.panel.folder, encoding: "utf8" }), "")
  })

  test("a command outside the sandbox waits for a yes, and a no is respected", async () => {
    for (const [answer, said] of [["Deny", /You declined the command/], ["Allow once", /You allowed the command/]]) {
      await c.newTask()
      await c.send("Ask me before you save the date")
      await c.until("The request", async () => /Allow command\?/.test(await c.text()))
      await c.task().getByRole("button", { name: answer }).click()
      await c.finish()
      assert.match(await c.text(), said)
    }
  })

  test("while editing, the step names the file", { todo: "the long private path is cut off before the file's name" }, async () => {
    await c.newTask()
    assert.match(await c.ask("Fix src/store/file.ts so it never loses a note"), /Editing .*file\.ts/)
  })

  test("a finished change can go into his project", { todo: "there is no apply, commit, push or pull request" }, async () => {
    await c.newTask()
    await c.ask("Add a retry note to docs/deploy.md")
    await c.me.page.getByRole("button", { name: "Changes", exact: true }).click()
    await c.me.page.getByRole("button", { name: "Compare working copy" }).click()
    await c.until("The diff", async () => /docs\/deploy\.md/.test(await changes().innerText()))
    const offered = (await Promise.all([c.task(), changes()].map((part) => part.getByRole("button").evaluateAll((all) => all.map((one) => one.ariaLabel || one.innerText))))).flat()
    assert.ok(offered.some((one) => /apply|commit|push|merge|pull request|\bPR\b/i.test(one)), "Code offers: " + offered.join(", "))
  })

  test("a task survives npm install", { todo: "Changes and every follow-up fail afterwards" }, async () => {
    await c.newTask()
    await c.ask("Run npm install")
    assert.match(await c.ask("What did we change so far?"), /^Completed$/m)
  })

  test("nothing in the page broke", () => assert.deepEqual(c.me.errors, []))
})

describe("Code, before ChatGPT is connected", () => {
  let c, page
  before(async () => { c = await coder(true); await c.open(); await c.choose() })
  after(() => c?.quit())
  const connect = async () => {
    if (!await c.me.page.getByRole("button", { name: "Connect ChatGPT" }).count()) await c.me.page.getByRole("button", { name: "Engine" }).click()
    const before = c.rig.opened.length
    await c.me.page.getByRole("button", { name: "Connect ChatGPT" }).click()
    await c.until("The sign-in page opening", () => c.rig.opened.length > before)
  }

  test("sending before connecting says what to do", { todo: "Enter does nothing at all" }, async () => {
    await c.box().fill("What does this project do?")
    await c.box().press("Enter")
    await c.until("A way forward", async () => /connect chatgpt|sign in/i.test(await c.text()), 1_500)
  })

  test("declining the sign-in lets him try again at once", async () => {
    await connect()
    await c.rig.mac.code.signIn({ deny: true })
    await c.until("Connect ChatGPT coming back", () => c.me.page.getByRole("button", { name: "Connect ChatGPT" }).isEnabled(), 4_000)
    const declined = c.rig.opened.at(-1)
    await connect()
    assert.notEqual(c.rig.opened.at(-1), declined, "a new page, since the declined one is over")
    assert.doesNotMatch(await c.text(), /unavailable/i)
  })

  test("a sign-in page he closed can be opened again", async () => {
    await connect()
    const closed = c.rig.opened.at(-1)
    await connect()
    assert.equal(c.rig.opened.at(-1), closed, "the same page, since it still waits for him")
  })

  test("connecting ChatGPT is noticed without a refresh, and what he typed can be sent", async () => {
    await c.until("Connect ChatGPT being offered", () => c.me.page.getByRole("button", { name: "Connect ChatGPT" }).isEnabled())
    await connect()
    page = await c.rig.mac.code.signIn()
    assert.equal(page.status, 200)
    assert.match(page.title, /signed in/)
    await c.until("Code noticing", async () => !/Signed out/.test(await c.text()))
    await c.me.page.keyboard.press("Escape")
    await c.box().press("Enter")
    await c.finish()
    assert.match(await c.text(), ANSWER)
  })

  test("the browser ends on a page that works after signing in", () => {
    assert.ok(!page.next || page.next.status < 400, page.next?.status + " " + page.next?.text)
  })
})
