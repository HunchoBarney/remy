import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { after, before, beforeEach, describe, test } from "node:test"
import { makeRepo } from "../code/index.mjs"
import { person } from "../lib/person.mjs"
import { buildHome, startRig } from "../rig.mjs"

const home = process.env.REMY_RIG_NO_BUILD ? undefined : buildHome()
const DONE = /^(Done|Failed|Stopped)$/m
const ACTIVE = /^(Starting|Running|Needs you|Stopping|Waiting.*)$/m
const ANSWER = /is a small HTTP service that stores short notes/
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

/** Keeps every state the open task shows, however short, in `window.shown`. */
const keepStates = () => {
  window.shown = []
  setInterval(() => {
    const task = document.querySelector('section[aria-label="Coding task"]')
    const state = [task?.querySelector(".code-heading + div")?.innerText, ...[...task?.querySelectorAll("[role=log] li") ?? []].map((row) => row.innerText)]
      .map((text) => text?.trim().replace(/\s+/g, " ")).filter(Boolean).join(" | ")
    if (state && state !== window.shown.at(-1)) window.shown.push(state)
  }, 5)
}

/** Someone at the Code page with the harness on, and the project its folder panel returns. */
async function coder(code) {
  const rig = await startRig({ home, code: { signedIn: true, harness: true, ...code } })
  const me = await person(rig)
  me.context.setDefaultTimeout(8_000)
  await me.context.addInitScript(keepStates)
  const task = () => me.page.getByRole("region", { name: "Coding task" })
  const list = () => me.page.getByRole("navigation", { name: "Projects" })
  const pane = () => me.page.locator("aside.code-review")
  const status = () => task().locator(".code-heading + div").innerText({ timeout: 1_000 }).catch(() => "")
  const text = () => task().innerText()
  const it = {
    rig, me, task, list, pane, status, text,
    log: () => task().getByRole("log").innerText(),
    message: () => task().getByRole("textbox", { name: "Message" }),
    button: (name, exact = true) => me.page.getByRole("button", { name, exact }).first(),
    async until(what, look, limit = 20_000) {
      for (const started = Date.now(); Date.now() - started < limit; await me.page.waitForTimeout(50)) if (await look()) return Date.now() - started
      assert.fail(what + " did not happen within " + limit / 1000 + " s. Code showed:\n" + await text().catch(() => "nothing") + (await pane().count() ? "\nBeside it:\n" + await pane().innerText() : "")
        + "\nIn the message box: " + await it.message().inputValue({ timeout: 500 }).catch(() => "no box") + "\nIn the list:\n" + await list().innerText({ timeout: 500 }).catch(() => "nothing"))
    },
    async open() {
      await me.go("Code")
      await it.until("Codex getting ready", async () => /^Codex$(?!\n+(Starting…|Unavailable))/m.test(await text()))
    },
    async choose(folder = rig.panel.folder) {
      rig.panel.folder = folder
      await it.back()
      await list().or(task()).getByRole("button", { name: /^Choose (folder|project)/ }).first().click()
      const menu = me.page.getByRole("button", { name: "Choose folder…" })
      if (await menu.isVisible().catch(() => false)) await menu.click()
      await me.page.waitForTimeout(800)
    },
    /** The page ignores a second press on the same spot within half a second, and Task options comes up right there. */
    async back() {
      if (!await pane().count()) return
      await pane().getByRole("button", { name: "Back to task" }).click()
      await me.page.waitForTimeout(600)
    },
    async newTask(project = "notes-api") {
      await it.back()
      await list().getByRole("button", { name: "New task in " + project, exact: true }).click()
    },
    async start(words, project) {
      await it.newTask(project)
      await task().getByRole("textbox", { name: "Task" }).fill(words)
      await it.until("Start being offered", () => it.button("Start").isEnabled())
      await task().getByRole("textbox", { name: "Task" }).press("Enter")
      await it.until("“" + words + "” opening", () => it.message().count())
    },
    finish: (limit) => it.until("The task ending", async () => DONE.test(await status()), limit),
    async ask(words, project) { await it.start(words, project); await it.finish(); return it.log() },
    async say(words) { await it.message().fill(words); await it.message().press("Enter"); await it.until("“" + words + "” going out", async () => ACTIVE.test(await status())); },
    async show(name) { await task().getByRole("group", { name: "Results" }).locator('[data-pane="' + name + '"]').click(); await pane().waitFor() },
    folder: () => execFileSync("git", ["-C", rig.panel.folder, "worktree", "list", "--porcelain"], { encoding: "utf8" }).match(/^worktree (.*)/gm).at(-1).slice(9),
    /** Lets every task end before the next journey, answering no to what one still asks. */
    async quiet() {
      await it.back()
      const busy = list().getByRole("button", { name: /, (Starting|Running|Needs you|Stopping)$/ })
      for (let tries = 0; tries < 6 && await busy.count(); tries++) {
        await busy.first().click()
        const no = task().getByRole("button", { name: /^(Skip|Deny)$/ })
        if (await no.count()) await no.click()
        await it.finish(10_000).catch(() => {})
      }
    },
    async restart() { await rig.restart(); await me.reopen(); me.errors.length = 0; await it.open() },
    async quit() { await me?.close(); await rig.stop() },
  }
  return it
}

describe("Code with the harness: one task from asking to GitHub", () => {
  let c, before_
  before(async () => { c = await coder(); await c.open(); await c.choose(); before_ = git(c.rig.panel.folder, "rev-parse", "HEAD") })
  after(() => c?.quit())

  test("he asks for a fix, and the file changes in the task's own folder", async () => {
    assert.match(await c.ask("Fix src/store/file.ts so two writes at once keep both notes"), /I changed src\/store\/file\.ts/)
    assert.equal(git(c.rig.panel.folder, "status", "--short"), "")
    assert.equal(git(c.rig.panel.folder, "rev-parse", "HEAD"), before_)
    await c.me.shot("harness-fixed")
  })

  test("he sees which files changed, and the lines", async () => {
    await c.show("Changes")
    await c.until("The changed file", async () => /file\.ts/.test(await c.pane().innerText()))
    await c.pane().getByRole("button", { name: /file\.ts/ }).click()
    await c.until("The new line", async () => /two writes at once keep both notes/.test(await c.pane().innerText()))
    await c.me.shot("harness-changes")
  })

  test("he commits it", async () => {
    await c.pane().getByRole("textbox", { name: "Commit message" }).fill("Keep both notes")
    await c.pane().getByRole("button", { name: /^Commit 1 file/ }).click()
    await c.until("The commit", () => git(c.folder(), "log", "-1", "--format=%s") === "Keep both notes")
    assert.equal(git(c.folder(), "log", "-1", "--format=%an"), "Rig Person")
  })

  test("he pushes it, with a token only GitHub's stand-in takes", async () => {
    const branch = git(c.folder(), "branch", "--show-current")
    await c.until("Push being offered", () => c.button("Push").count())
    await c.button("Push").click()
    const origin = c.rig.panel.folder + ".origin.git"
    await c.until("The branch on the remote", () => git(origin, "branch", "--list", branch) !== "")
    assert.equal(git(origin, "log", "-1", "--format=%s", branch), "Keep both notes")
    await c.until("Push finishing", async () => !await c.button("Push").count())
    await c.me.shot("harness-pushed")
  })

  test("he removes the task's folder once the work is on GitHub, and brings it back", async () => {
    const folder = c.folder()
    await c.back()
    await c.button("Task options").click()
    await c.me.page.getByRole("menuitem", { name: "Remove folder" }).click()
    await c.until("The folder going", () => !existsSync(folder))
    await c.button("Restore").click()
    await c.until("The folder coming back", () => existsSync(join(folder, "src/store/file.ts")))
    assert.equal(git(folder, "log", "-1", "--format=%s"), "Keep both notes")
  })

  const merge = async (into) => {
    await c.pane().getByRole("button", { name: "Merge" }).click()
    const dialog = c.me.page.getByRole("alertdialog")
    assert.match(await dialog.innerText(), new RegExp("Merge #1 into " + into + "\\?"))
    await dialog.getByRole("button", { name: "Merge" }).click()
  }

  test("he opens a pull request with his own words", async () => {
    await c.show("Pull request")
    await c.pane().getByLabel("Title").fill("Keep both notes when two writes meet")
    await c.pane().getByLabel("Description").fill("Two writes at once lost one of them.")
    await c.pane().getByRole("button", { name: "Open pull request" }).click()
    await c.until("The pull request", async () => /#1 on GitHub/.test(await c.pane().innerText()))
    const [pull] = c.rig.github.hub.pulls
    assert.deepEqual([pull.title, pull.body, pull.baseRefName, pull.headRefName], ["Keep both notes when two writes meet", "Two writes at once lost one of them.", "main", git(c.folder(), "branch", "--show-current")])
    await c.me.shot("harness-pull-request")
  })

  test("he sees its checks and what someone wrote", async () => {
    const { hub } = c.rig.github
    hub.pulls[0].checks = { state: "SUCCESS", contexts: { nodes: [{ __typename: "CheckRun", name: "unit tests", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null }] } }
    hub.comments.push({ id: "one", author: { login: "sam" }, body: "Looks right to me.", url: "https://github.test/one", createdAt: new Date().toISOString() })
    await c.back()
    await c.show("Pull request")
    await c.until("The check and the comment", async () => /Checks passed[^]*unit tests[^]*Looks right to me\./.test(await c.pane().innerText()))
    await c.me.shot("harness-checks")
  })

  test("a pull request that now goes somewhere else isn't merged until he says yes to that", async () => {
    const [pull] = c.rig.github.hub.pulls
    pull.baseRefName = "feature/search"
    await merge("main")
    await c.until("The reason", async () => /now goes to feature\/search/.test(await c.pane().innerText()))
    await c.until("Where it goes now", async () => /into feature\/search/.test(await c.pane().innerText()))
    assert.equal(pull.state, "OPEN")
    await c.me.shot("harness-base-changed")
    pull.baseRefName = "main"
    await merge("feature/search")
    await c.until("Where it goes again", async () => /into main/.test(await c.pane().innerText()))
    assert.equal(pull.state, "OPEN")
  })

  test("he merges it after one yes, and cleans up", async () => {
    await merge("main")
    await c.until("The merge", async () => /Merged/.test(await c.pane().innerText()))
    const origin = c.rig.panel.folder + ".origin.git"
    assert.equal(git(origin, "log", "-1", "--format=%s", "main"), "Keep both notes when two writes meet (#1)")
    assert.deepEqual(c.rig.github.hub.calls.map(([method]) => method), ["POST", "PUT"])
    await c.me.shot("harness-merged")
    const folder = c.folder()
    await c.back()
    await c.button("Clean up").click()
    await c.until("The folder going", () => !existsSync(folder))
    assert.equal(await c.me.page.getByRole("alertdialog").count(), 0, "merged work isn't lost work")
  })

  test("nothing in the page broke", () => assert.deepEqual(c.me.errors, []))
})

describe("Code with the harness: his real projects", () => {
  let c
  before(async () => { c = await coder(); await c.open() })
  beforeEach(() => c.quiet())
  after(() => c?.quit())

  for (const [kind, what] of Object.entries({
    worktree: "a linked worktree", detached: "a checkout with no branch", husky: "a project with Husky hooks", lfs: "a project with Git LFS",
    submodule: "a project with a submodule", symlink: "a project with a symlink", gh: "a project the GitHub CLI has used", "vscode-merge-base": "a project VS Code has used",
  })) test("he can work in " + what, async () => {
    const made = makeRepo(join(c.rig.dir, "kinds", kind), kind)
    c.rig.github.publish(made)
    const had = [git(made.path, "status", "--short"), git(made.path, "rev-parse", "HEAD")]
    await c.choose(made.path)
    const name = kind === "worktree" ? basename(made.main) : kind
    assert.match(await c.ask("Fix src/config.ts so an empty port is refused", name), ANSWER)
    await c.show("Changes")
    await c.until("The changed file", async () => /config\.ts/.test(await c.pane().innerText()))
    await c.pane().getByRole("button", { name: /^Commit 1 file/ }).click()
    await c.until("The commit", () => git(c.folder(), "log", "-1", "--format=%s").startsWith("Fix src/config.ts"))
    assert.deepEqual([git(made.path, "status", "--short"), git(made.path, "rev-parse", "HEAD")], had, "his own folder changed")
  })

  test("a Git LFS image is committed, and its push says to use Terminal", async () => {
    c.rig.panel.folder = join(c.rig.dir, "kinds", "lfs")
    await c.ask("Edit docs/diagram.png", "lfs")
    await c.show("Changes")
    await c.pane().getByRole("button", { name: /^Commit 1 file/ }).click()
    await c.until("The commit", () => git(c.folder(), "status", "--short") === "")
    assert.match(git(c.folder(), "show", "HEAD:docs/diagram.png"), /^version https:\/\/git-lfs\.github\.com\/spec\/v1/)
    await c.back()
    await c.button("Push").click()
    await c.until("The reason", async () => /changed Git LFS files, which Remy can't push yet/.test(await c.text()))
  })

  test("a file that needs the project's own program isn't committed, and Changes says why", async () => {
    const made = makeRepo(join(c.rig.dir, "kinds", "filter"), "filter")
    await c.choose(made.path)
    await c.until("The warning", async () => /program/.test(await c.text()))
    await c.ask("Edit data/people.csv", "filter")
    await c.show("Changes")
    await c.pane().getByRole("button", { name: /^Commit 1 file/ }).click()
    await c.until("The reason", async () => /data\/people\.csv goes through a program/.test(await c.pane().innerText()))
    await c.me.shot("harness-filtered")
  })

  test("a folder that can't be used says why", async () => {
    const plain = join(c.rig.dir, "plain")
    mkdirSync(plain)
    await c.newTask("gh")
    await c.choose(plain)
    await c.until("The reason", async () => /git/i.test((await c.text()).replace(/GitHub/g, "")))
    await c.me.shot("harness-refused")
  })

  test("nothing in the page broke", () => assert.deepEqual(c.me.errors, []))
})

describe("Code with the harness: when a task's folder can't be made", () => {
  let c
  before(async () => { c = await coder({ slowSeconds: 20, maxRunning: 1 }); await c.open(); await c.choose() })
  after(() => c?.quit())

  test("what he wrote stays, says why, still waits after Remy opens again, and goes once", async () => {
    const stopped = async () => /^Stopped$/m.test(await c.status())
    await c.start("Explain the parser slowly")
    await c.until("Codex working", async () => /Looking through the project/.test(await c.log()))
    await c.start("Explain the router")
    await c.until("Its place in line", async () => /Waiting/.test(await c.status()))
    const folders = dirname(c.folder())
    const held = () => c.task().getByRole("list", { name: "Queued messages" })
    const waiting = async (...words) => (await held().count() ? await held().innerText() : "").split("\n").filter((line) => /^Describe/.test(line)).join() === words.join()
    await c.message().fill("Describe the config")
    await c.button("Queue").click()
    await c.until("The queued message", async () => /Describe the config/.test(await c.text()))
    await c.button("Stop").click()
    await c.until("Stop", stopped)
    await c.list().getByRole("button", { name: /^Explain the parser slowly/ }).click()
    await c.button("Stop").click()
    await c.until("Stop", stopped)
    await c.list().getByRole("button", { name: /^Explain the router/ }).click()
    chmodSync(folders, 0o500)
    try {
      await c.message().fill("Describe the seed script")
      await c.message().press("Enter")
      await c.until("The failure", async () => /^Failed$/m.test(await c.status()))
      assert.match(await c.log(), /Git couldn't make a folder for this task\. Your message waits, and goes after your next one\./)
      await c.me.shot("harness-folder-failed")
      await c.until("The message waiting", () => waiting("Describe the seed script", "Describe the config"))
      assert.doesNotMatch(await c.log(), /Describe the seed script/, "it isn't in the conversation too")
      await c.message().fill("Describe the build")
      await c.message().press("Enter")
      await c.until("Both waiting", async () => await waiting("Describe the build", "Describe the seed script", "Describe the config") && /^Failed$/m.test(await c.status()))
      assert.match(await c.log(), /Your message waits, and goes after your next one\./)
      await c.restart()
      await c.list().getByRole("button", { name: /^Explain the router/ }).click()
      await c.until("All messages waiting", async () => await held().getByRole("listitem").count() === 3)
      assert.match(await held().innerText(), /Held\s+Describe the build\s+Held\s+Describe the seed script\s+Held\s+Describe the config/)
      await c.me.shot("harness-folder-failed-reopened")
    } finally {
      chmodSync(folders, 0o700)
    }
    await c.message().fill("Describe the changelog first")
    await c.message().press("Enter")
    await c.until("The queue going out", async () => !await c.task().getByRole("list", { name: "Queued messages" }).count(), 40_000)
    await c.finish(40_000)
    for (const words of ["Describe the changelog first", "Describe the build", "Describe the seed script", "Describe the config"])
      assert.equal((await c.log()).split("\n").filter((line) => line.trim() === words).length, 1, words + " in:\n" + await c.log())
    await c.me.shot("harness-folder-failed-sent")
  })
})

describe("Code with the harness: day to day", () => {
  let c
  before(async () => { c = await coder({ slowSeconds: 5 }); await c.open(); await c.choose() })
  beforeEach(() => c.quiet())
  after(() => c?.quit())

  test("quitting and opening again keeps each task's name and conversation", async () => {
    await c.ask("Describe the seed script")
    await c.restart()
    await c.list().getByRole("button", { name: /^Describe the seed script/ }).click()
    await c.until("The conversation", async () => ANSWER.test(await c.log()))
    await c.me.shot("harness-after-quit")
  })

  test("his first message goes out even while Codex is still starting, once", async () => {
    const words = "Describe the project"
    await c.rig.restart()
    await c.me.reopen()
    c.me.errors.length = 0
    await c.me.go("Code")
    await c.newTask()
    assert.match(await c.text(), /Starting…/)
    const box = c.task().getByRole("textbox", { name: "Task" })
    await box.fill(words)
    await box.press("Enter")
    await c.me.shot("harness-sent-while-starting")
    assert.equal(await box.inputValue(), "")
    assert.match(await c.task().getByRole("list", { name: "Starting" }).innerText(), new RegExp("Waiting\\s+" + words))
    await c.until("The task opening", () => c.message().count(), 30_000)
    await c.finish()
    assert.match(await c.log(), ANSWER)
    await c.me.shot("harness-sent-while-starting-done")
    assert.equal(await c.list().getByRole("button", { name: /^Describe the project/ }).count(), 1)
  })

  test("after npm install, Changes works and leaves node_modules out", async () => {
    await c.ask("Run npm install, then add a note to docs/deploy.md")
    assert.ok(existsSync(join(c.folder(), "node_modules/.bin/tsc")))
    await c.show("Changes")
    await c.until("The changed file", async () => /deploy\.md/.test(await c.pane().innerText()))
    assert.doesNotMatch(await c.pane().innerText(), /node_modules/)
  })

  test("he saves a test command, and only what changed is tested", async () => {
    const worktrees = () => git(c.rig.panel.folder, "worktree", "list", "--porcelain").match(/^worktree .*/gm)
    const existing = worktrees()
    await c.ask("Run npm install, then edit src/model/note.ts")
    const created = worktrees().filter((line) => !existing.includes(line))
    assert.equal(created.length, 1)
    const folder = created[0].slice(9)
    assert.equal(git(folder, "diff", "--name-only"), "src/model/note.ts")
    const source = join(folder, "src/model/note.ts")
    const working = readFileSync(source, "utf8")
    const broken = working.replace("text: text.trim()", "text")
    assert.notEqual(broken, working)
    await c.show("Tests")
    await c.pane().getByRole("button", { name: "Set up tests" }).click()
    const dialog = c.me.page.getByRole("dialog")
    await dialog.getByLabel("Install").fill("")
    await dialog.getByLabel("Test").fill("npm test")
    await dialog.getByRole("button", { name: "Save commands" }).click()
    const run = c.pane().getByRole("button", { name: "Test what changed" })
    const output = c.pane().getByLabel("Test output")
    try {
      writeFileSync(source, broken)
      await run.click()
      await c.until("the affected test failing", async () =>
        /Tests failed.*What changed/.test(await c.pane().innerText()) &&
        /not ok \d+ - a note keeps its text/.test(await output.innerText()))
    } finally {
      writeFileSync(source, working)
    }
    await run.click()
    await c.until("the affected tests passing", async () =>
      /Tests passed.*What changed.*Only the tests that import the file this task changed\./.test(await c.pane().innerText()) &&
      /^# pass 2$/m.test(await output.innerText()))
    await c.me.shot("harness-tests")
  })

  test("after npm install, a follow-up works", async () => {
    await c.ask("Run npm install")
    await c.say("What did we change so far?")
    await c.finish()
    assert.match(await c.log(), /Earlier you asked: "Run npm install"/)
  })

  test("he steers a running task", async () => {
    await c.start("Explain every file slowly")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.message().fill("Mention the tests too")
    await c.button("Steer").click()
    await c.finish()
    assert.match(await c.log(), /You also said: "Mention the tests too"/)
  })

  test("he queues a message for when the task is done", async () => {
    await c.start("Explain the store slowly")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.message().fill("Then describe the router")
    await c.button("Queue").click()
    await c.until("The answer to it", async () => /Earlier you asked: "Explain the store slowly"/.test(await c.log()))
  })

  test("several tasks run at once in one project, each in its own folder", async () => {
    for (const what of ["store", "router", "config"]) await c.start("Explain the " + what + " slowly")
    await c.until("All three running", async () => await c.list().getByRole("button", { name: /^Explain the (store|router|config) slowly, Running$/ }).count() === 3, 10_000)
    await c.me.shot("harness-three-at-once")
    for (const what of ["store", "router", "config"]) {
      await c.list().getByRole("button", { name: new RegExp("^Explain the " + what + " slowly") }).first().click()
      await c.finish()
      assert.match(await c.log(), ANSWER)
    }
  })

  test("the answer appears as Codex writes it", async () => {
    await c.start("Explain every file slowly")
    await c.until("Part of the answer", async () => ANSWER.test(await c.log()) && /Running/.test(await c.status()), 9_000)
  })

  test("Codex's question is answered with one of its choices", async () => {
    await c.start("Raise one question, then plan the search route")
    await c.until("The question", async () => /Should I keep this small/.test(await c.text()))
    await c.me.shot("harness-question")
    await c.task().getByRole("radio", { name: /^Keep it small/ }).check()
    await c.button("Answer").click()
    await c.finish()
    assert.match(await c.log(), /You chose: Keep it small/)
  })

  test("a question he skips doesn't hold the task up", async () => {
    await c.start("Raise one question, then plan the search route")
    await c.until("The question", async () => /Should I keep this small/.test(await c.text()))
    await c.button("Skip").click()
    await c.finish()
    assert.match(await c.log(), /You didn't answer my question/)
  })

  test("Stop ends a running task", async () => {
    await c.start("Explain the store slowly")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.button("Stop").click()
    await c.until("Stop", async () => /^Stopped$/m.test(await c.status()), 3_000)
  })

  test("Stop holds what is queued until he writes again, and his words go first", async () => {
    await c.start("Explain the schema slowly")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.message().fill("Then describe the router")
    await c.button("Queue").click()
    await c.until("The queued message", async () => /Then describe the router/.test(await c.text()))
    await c.button("Stop").click()
    await c.until("Stop", async () => /^Stopped$/m.test(await c.status()))
    await c.until("The queue being held", async () => /Waiting messages go after your next one/.test(await c.text()))
    await c.me.shot("harness-held")
    await c.message().fill("Describe the config first")
    await c.message().press("Enter")
    await c.until("Both answers", async () => /Earlier you asked: "Describe the config first"/.test(await c.log()))
    assert.match(await c.log(), /Describe the config first[^]*Then describe the router/)
  })

  test("what he writes as soon as it says Stopped runs to its end, though Stop isn't answered yet", async () => {
    await c.start("Explain the changelog slowly")
    await c.until("Codex working", async () => /Looking through the project/.test(await c.log()))
    let sent, answered = false
    const wrote = new Promise((done) => { sent = done })
    await c.me.page.route((url) => url.pathname === "/native/code", async (route) => {
      const asked = route.request().postData() ?? ""
      if (/"type":"message"/.test(asked)) sent(!answered)
      if (!/"type":"stop"/.test(asked)) return route.continue()
      const response = await route.fetch()
      await wrote
      answered = true
      await route.fulfill({ response })
    })
    await c.message().fill("Describe the seed script instead")
    await c.me.page.evaluate(() => {
      const task = document.querySelector('section[aria-label="Coding task"]')
      const press = () => {
        if (!/^Stopped$/m.test(task.querySelector(".code-heading + div")?.innerText ?? "")) return
        seen.disconnect()
        task.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
      }
      const seen = new MutationObserver(press)
      seen.observe(task, { subtree: true, childList: true, characterData: true })
    })
    await c.button("Stop").click()
    assert.equal(await Promise.race([wrote, c.me.page.waitForTimeout(10_000).then(() => "nothing")]), true, "his message went out before Stop was answered")
    await c.until("The new turn's answer", async () => /Describe the seed script instead[^]*stores short notes/.test(await c.log()))
    await c.finish()
    assert.match(await c.status(), /Done/)
    await c.me.page.unrouteAll({ behavior: "wait" })
  })

  test("Stop everything ends every task", async () => {
    for (const what of ["parser", "server"]) await c.start("Explain the " + what + " slowly")
    const listed = (state) => c.list().getByRole("button", { name: new RegExp("^Explain the (parser|server) slowly, " + state + "$") }).count()
    await c.until("Both running", async () => await listed("Running") === 2)
    await c.me.page.keyboard.press("Meta+k")
    await c.me.page.getByRole("option", { name: "Stop everything" }).click()
    await c.me.sees("Stopped everything Remy was doing")
    assert.equal(await listed("Running"), 0)
    assert.equal(await listed("(Interrupted|Stopped)"), 2)
  })

  test("removing a folder with work that is nowhere else says what would be lost", async () => {
    await c.ask("Add a backup note to docs/deploy.md")
    const folder = c.folder()
    await c.button("Task options").click()
    await c.me.page.getByRole("menuitem", { name: "Remove folder" }).click()
    const dialog = c.me.page.getByRole("alertdialog")
    await dialog.waitFor()
    await c.me.shot("harness-would-be-lost")
    await dialog.getByRole("button", { name: "Keep it" }).click()
    assert.ok(existsSync(folder))
  })

  test("a task Remy crashed in is still there, and says what happened", async () => {
    await c.start("Explain the deploy notes slowly")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.rig.mac.code.kill("bridge")
    await c.restart()
    const kept = c.list().getByRole("button", { name: /^Explain the deploy notes slowly/ })
    await c.until("The task being listed", () => kept.count())
    await kept.click()
    await c.finish()
    await c.me.shot("harness-after-crash")
    await c.until("Its conversation", async () => /Explain the deploy notes slowly/.test(await c.log()))
    assert.equal(await c.message().count(), 1)
  })

  /** A project with enough files that making a task's folder takes a while. */
  const large = async () => {
    const folder = join(c.rig.dir, "large")
    if (!existsSync(folder)) {
      makeRepo(folder)
      for (let i = 0; i < 20_000; i++) {
        const part = join(folder, "data", String(Math.floor(i / 200)))
        if (i % 200 === 0) mkdirSync(part, { recursive: true })
        writeFileSync(join(part, i + ".txt"), "note " + i + "\n")
      }
      git(folder, "add", "-A")
      git(folder, "-c", "user.name=rig-person", "-c", "user.email=person@example.invalid", "commit", "-qm", "Add the notes")
    }
    await c.choose(folder)
  }
  /** How many turns Codex was given with these words. */
  const begun = (words) => c.rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start" && JSON.stringify(frame.params.input).includes(words)).length

  for (const [ends, end] of [["crashed", () => c.rig.mac.code.kill("bridge")], ["was quit", () => {}]]) test("a task goes on by itself when Remy " + ends + " before its folder was ready", async () => {
    const words = "Explain the docs slowly, first try " + (ends === "crashed" ? "one" : "two")
    await large()
    await c.start(words, "large")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await end()
    await c.restart()
    const kept = c.list().getByRole("button", { name: new RegExp("^" + words) })
    await c.until("The task being listed", () => kept.count())
    await kept.click()
    await c.until("Codex answering", async () => ANSWER.test(await c.log()), 40_000)
    await c.finish()
    assert.match(await c.status(), /Done/)
    await c.until("His words, once", async () => (await c.log()).split(words).length === 2)
    const shown = await c.me.page.evaluate(() => window.shown.filter((state) => state.startsWith("large")))
    assert.ok(shown.some((state) => state.includes("Making its own copy of the project")), "its folder was made again")
    const after = shown.slice(shown.findIndex((state) => /Starting|Running/.test(state)))
    assert.ok(!after.some((state) => /Stopped|Failed|unavailable/i.test(state)), "it stopped on the way: " + after.join(" -> "))
    assert.equal(await kept.count(), 1)
  })

  test("Stop as soon as such a task is back keeps it from starting", async () => {
    const words = "Explain the docs slowly, then stop"
    await large()
    await c.start(words, "large")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.rig.mac.code.kill("bridge")
    await c.rig.restart()
    await c.me.reopen()
    c.me.errors.length = 0
    await c.me.go("Code")
    const at = await c.me.page.waitForFunction((words) => {
      const task = document.querySelector('section[aria-label="Coding task"]')
      const stop = [...task?.querySelectorAll("button") ?? []].find((button) => button.innerText.trim() === "Stop" && !button.disabled)
      if (!stop || !task.querySelector(".code-heading").innerText.includes(words)) return false
      const { x, y, width, height } = stop.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    }, words, { polling: 5, timeout: 40_000 })
    const { x, y } = await at.jsonValue()
    await c.me.page.mouse.click(x, y)
    await c.until("Stop", async () => /^Stopped$/m.test(await c.status()) || !(await c.list().innerText()).includes(words))
    await c.me.page.waitForTimeout(3_000)
    assert.ok(!begun(words), "Codex was given the task he stopped")
  })

  test("a task Remy crashed in while Codex worked keeps its name and conversation", async () => {
    await c.start("Explain the seed script slowly")
    await c.until("Codex working", async () => /Looking through the project/.test(await c.log()))
    await c.rig.mac.code.kill("bridge")
    await c.restart()
    const kept = c.list().getByRole("button", { name: /^Explain the seed script slowly/ })
    await c.until("The task being listed", () => kept.count())
    await kept.click()
    await c.finish()
    await c.until("Its conversation", async () => /Explain the seed script slowly[^]*Code stopped while this task was running/.test(await c.log()))
  })

  /** Codex reads what is said into a turn before its next step, so not while it writes its answer. */
  const sayUnread = async (task, words) => {
    await c.start(task)
    await c.until("Codex answering", async () => ANSWER.test(await c.log()))
    await c.message().fill(words)
    await c.message().press("Enter")
    await c.until("His message", async () => (await c.log()).includes(words))
  }

  test("a message Codex hadn't read when Remy was quit runs once after that, and shows once", async () => {
    const words = "Describe the backup script too"
    await sayUnread("Explain the license slowly", words)
    assert.equal(begun(words), 0)
    await c.restart()
    await c.list().getByRole("button", { name: /^Explain the license slowly/ }).click()
    await c.until("Codex being given it", () => begun(words))
    await c.until("Its turn ending", async () => /^Done$/m.test(await c.status()))
    await c.until("His message", async () => (await c.log()).includes(words))
    await c.me.page.waitForTimeout(3_000)
    assert.equal(begun(words), 1)
    assert.equal((await c.log()).split(words).length - 1, 1)
  })

  test("Stop is confirmed although Code's engine crashes with it, and the task goes on after that", async () => {
    const words = "Describe the release script too"
    await sayUnread("Explain the tests slowly", words)
    await c.button("Stop").click()
    await c.rig.mac.code.kill("t3")
    await c.until("Stop", async () => /^Stopped$/m.test(await c.status()))
    await c.say("Describe the router instead")
    await c.finish()
    assert.match(await c.status(), /^Done$/m)
    assert.doesNotMatch(await c.text(), /not confirmed/i)
    assert.equal(begun(words), 0, "Codex was given a message he stopped")
  })

  test("a command outside the sandbox waits for one yes", async () => {
    await c.start("Ask me before you save the date")
    await c.until("The request", async () => /Allow command\?/.test(await c.text()))
    await c.button("Allow once").click()
    await c.finish()
    assert.match(await c.log(), /You allowed the command/)
    assert.equal(c.rig.panel.asked.length, 0, "a second question came up in a Mac panel")
  })

  test("nothing in the page broke", () => assert.deepEqual(c.me.errors, []))
})

describe("Code with the harness: a Mac with room for one task", () => {
  let c
  before(async () => { c = await coder({ slowSeconds: 4, maxRunning: 1 }); await c.open(); await c.choose() })
  after(() => c?.quit())

  test("a second task waits its turn, says why, and then runs", async () => {
    await c.start("Explain the store slowly")
    await c.until("Running", async () => /Running/.test(await c.status()))
    await c.start("Describe the router")
    await c.until("Waiting", async () => /Other tasks are running · 1st in line/.test(await c.status()))
    await c.me.shot("harness-waiting")
    await c.finish()
    assert.match(await c.log(), ANSWER)
  })

  test("nothing in the page broke", () => assert.deepEqual(c.me.errors, []))
})
