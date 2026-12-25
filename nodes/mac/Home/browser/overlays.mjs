// Opens and closes one of each thing that opens over the page, in the engines the apps run in, and checks where the cursor is.
// `node --test browser/overlays.mjs` checks this copy of Home. ONLY=<words in a test's name> runs just those, ENGINES=webkit just that engine.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { after, before, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { chromium, webkit } from "playwright"
import { build } from "vite"

/** What is being done now, to name if the run has to be stopped: when nothing has finished for 2 minutes, or after 12. It takes 5 or 6 on GitHub. */
const doing = new Set(["building the page and starting the browsers"])
const stop = (why) => {
  console.error(`Stopped: ${why}. Still on: ${[...doing].join("; ")}`)
  process.exit(1)
}
const quiet = setTimeout(stop, 2 * 60_000, "nothing has finished for 2 minutes")
const whole = setTimeout(stop, 12 * 60_000, "12 minutes have passed")
const during = async (what, run) => {
  doing.add(what)
  try { return await run() } finally { doing.delete(what); quiet.refresh() }
}

const home = fileURLToPath(new URL("..", import.meta.url))
const dist = await mkdtemp(join(tmpdir(), "remy-overlays-"))
await build({ root: home, logLevel: "warn", publicDir: false, build: { outDir: dist, emptyOutDir: true, rolldownOptions: { input: join(home, "browser/overlays.html") } } })
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" }
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://home").pathname
  try { res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(await readFile(join(dist, path))) } catch { res.writeHead(404).end() }
})
await new Promise((done) => server.listen(0, "127.0.0.1", done))
const url = `http://127.0.0.1:${server.address().port}/browser/overlays.html`

const engines = Object.entries({ chromium, webkit }).filter(([name]) => (process.env.ENGINES ?? "chromium,webkit").split(",").includes(name))
const browsers = Object.fromEntries(await Promise.all(engines.map(async ([name, engine]) => [name, await engine.launch()])))
doing.clear()
after(async () => {
  await during("closing the browsers", () => Promise.all(Object.values(browsers).map((browser) => browser.close())))
  server.close()
  await rm(dist, { recursive: true, force: true })
  clearTimeout(quiet)
  clearTimeout(whole)
})

const kinds = ["menu", "picker", "dialog", "sheet", "confirm", "card"]
/** The buttons and boxes in the order Tab reaches them. */
const order = ["Note", ...["a", "b"].flatMap((row) => kinds.map((kind) => kind + "-" + row)), "Box"]

/** `slow` keeps what is closing in view for this long (ms). `held` keeps what it does once it has left the page back for this long. `limit` is how long to wait for each thing, well past the seconds WebKit can go without drawing on a busy Linux machine (see `drawOnce`). */
async function person(engine, { reduced = false, slow = 0, held = 0, limit = engine === "webkit" ? 15_000 : 5000 } = {}) {
  const context = await browsers[engine].newContext({ reducedMotion: reduced ? "reduce" : "no-preference", viewport: { width: 1263, height: 686 } })
  const page = await context.newPage()
  page.setDefaultTimeout(limit)
  if (held) await page.addInitScript((held) => {
    const real = window.setTimeout
    window.setTimeout = (run, wait, ...rest) => real(run, !wait && /defaultPrevented/.test(String(run)) ? held : wait, ...rest)
  }, held)
  await page.goto(url)
  await page.locator("main").waitFor()
  if (slow) await page.addStyleTag({ content: `[data-state=closed] { animation-duration: ${slow}ms !important }` })
  const me = {
    page,
    key: (key) => page.keyboard.press(key),
    /** Presses where a thing is, whatever is in front of it. */
    async press(id) {
      const box = await page.locator("#" + id).boundingBox()
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    },
    /** What is open, and what is still on the page. */
    open: () => page.evaluate(() => [...document.querySelectorAll("[data-overlay]")].filter((el) => el.closest("[data-state]").dataset.state === "open").map((el) => el.dataset.overlay)),
    there: () => page.evaluate(() => [...document.querySelectorAll("[data-overlay]")].map((el) => el.dataset.overlay)),
    /** What the cursor is on, and what open thing that is in. */
    cursor: () => page.evaluate(() => {
      const at = document.activeElement
      const over = at.closest("[role=dialog], [role=alertdialog], [role=menu]")
      return { on: at.id || at.getAttribute("aria-label") || at.tagName.toLowerCase(), ...(over && { in: (over.closest("[data-overlay]") ?? over.querySelector("[data-overlay]")).dataset.overlay }) }
    }),
    async until(what, want, note) {
      let got
      for (const end = Date.now() + limit; Date.now() < end; await page.waitForTimeout(15)) {
        got = await what()
        if (JSON.stringify(got) === JSON.stringify(want)) return
      }
      assert.deepEqual(got, want, note)
    },
    opens: (id) => me.until(me.open, [id], `${id} opens`),
    /** Counted by the page itself: on a busy machine it can stand still while time passes here, and what it was about to do would be missed. */
    wait: (ms) => page.evaluate((ms) => new Promise((done) => setTimeout(done, ms)), ms),
    /** Once everything closing has gone and has had its say. */
    async settle() {
      await page.waitForFunction(() => ![...document.querySelectorAll("[data-overlay]")].some((el) => el.closest("[data-state]").dataset.state === "closed"))
      await me.wait(held + 60)
    },
  }
  return me
}

const only = process.env.ONLY?.split(",")
const cases = []
const check = (name, how, run) => {
  for (const engine of Object.keys(browsers)) for (const reduced of how.reduced ?? [false, true]) {
    const full = `${engine}${reduced ? ", less motion" : ""}: ${name}`
    if (!only || only.every((word) => full.includes(word))) cases.push([full, () => during(full, async () => {
      const me = await person(engine, { ...how, reduced })
      try { await run(me) } finally { await me.page.context().close() }
    })])
  }
}

/** Opens `id` as he would, from the thing `from` that he was on. */
async function goTo(me, by, from, id) {
  if (by === "mouse") return me.press(id)
  const steps = order.indexOf(id) - order.indexOf(from)
  for (let i = 0; i < Math.abs(steps); i++) await me.key(steps > 0 ? "Tab" : "Shift+Tab")
  if (id !== "Box") await me.key("Enter")
}

for (const first of kinds) for (const second of [...kinds, "box"]) for (const by of ["mouse", "keyboard"]) for (const when of ["fades", "has just gone"]) {
  const how = when === "fades" ? { slow: 500 } : { held: 150, reduced: [false] }
  check(`${second} opened by ${by} as a ${first} ${when}`, how, async (me) => {
    const a = first + "-a", b = second === "box" ? "Box" : second + "-b"
    await me.page.getByLabel("Note").focus()
    await goTo(me, by, "Note", a)
    await me.opens(a)
    await me.until(async () => (await me.cursor()).in, a, "the cursor goes into the first")
    await me.key("Escape")
    await me.until(me.open, [])
    if (when === "has just gone") await me.until(me.there, [])
    if (second === "box") {
      if (by === "mouse") { const at = await me.page.getByLabel("Box").boundingBox(); await me.page.mouse.click(at.x + 20, at.y + 8) } else await goTo(me, by, a, b)
      await me.page.keyboard.type("hello", { delay: 60 })
      await me.settle()
      assert.equal(await me.page.getByLabel("Box").inputValue(), "hello")
      return assert.deepEqual(await me.cursor(), { on: "Box" })
    }
    await goTo(me, by, a, b)
    await me.opens(b)
    await me.settle()
    assert.deepEqual(await me.open(), [b], "the second stays open")
    assert.equal((await me.cursor()).in, b, "the cursor is in the second")
    await me.key("Escape")
    await me.until(me.open, [])
    await me.settle()
    assert.deepEqual(await me.cursor(), { on: b }, "the cursor goes back to the second's button")
  })
}

const keys = Object.fromEntries(kinds.map((kind, i) => [kind, ["F1", "F2", "F3", "F4", "F6", "F7"][i]]))
for (const kind of kinds.filter((kind) => kind !== "menu" && kind !== "picker")) {
  check(`words typed as a ${kind} fades go where he was`, { slow: 500 }, async (me) => {
    await me.page.getByLabel("Note").focus()
    await me.key(keys[kind])
    await me.opens(kind + "-key")
    await me.until(async () => (await me.cursor()).in, kind + "-key")
    await me.key("Escape")
    await me.page.keyboard.type("hello")
    await me.settle()
    assert.equal(await me.page.getByLabel("Note").inputValue(), "hello")
    assert.deepEqual(await me.cursor(), { on: "Note" })
  })
}
for (const kind of kinds) {
  check(`a ${kind} a key opened with the cursor nowhere leaves it on the page, the second time too`, {}, async (me) => {
    for (const time of ["first", "second"]) {
      await me.key(keys[kind])
      await me.opens(kind + "-key")
      await me.until(async () => (await me.cursor()).in, kind + "-key")
      await me.wait(100)
      await me.key("Escape")
      await me.until(me.open, [])
      await me.settle()
      assert.deepEqual(await me.cursor(), { on: "main" }, time)
    }
  })
  check(`a ${kind} opened again as it fades takes the cursor again`, { slow: 500 }, async (me) => {
    const id = kind + "-a"
    await me.press(id)
    await me.opens(id)
    await me.until(async () => (await me.cursor()).in, id)
    await me.key("Escape")
    await me.until(me.open, [])
    await me.press(id)
    await me.opens(id)
    await me.wait(700)
    assert.deepEqual(await me.open(), [id])
    assert.equal((await me.cursor()).in, id)
    await me.key("Escape")
    await me.settle()
    assert.deepEqual(await me.cursor(), { on: id })
  })
  // A press beside a confirmation is meant to do nothing.
  if (kind !== "confirm") check(`a press beside a ${kind} only closes it, and the cursor goes back`, { slow: 300 }, async (me) => {
    const id = kind + "-a"
    await me.press(id)
    await me.opens(id)
    await me.until(async () => (await me.cursor()).in, id)
    await me.wait(150)
    if (kind === "picker") await me.page.mouse.click(700, 500)
    else await me.press("far")
    await me.until(me.open, [])
    await me.settle()
    assert.equal(await me.page.locator("#far").textContent(), "Pressed 0")
    assert.deepEqual(await me.cursor(), { on: id })
  })
}
for (const outer of ["dialog", "sheet", "confirm", "card"]) for (const kind of kinds) {
  check(`Escape closes a ${kind} and not the ${outer} it is in`, { slow: 300 }, async (me) => {
    const box = outer + "-with", id = box + "-" + kind
    await me.press(box)
    await me.opens(box)
    await me.until(async () => (await me.cursor()).in, box)
    await me.wait(150)
    await me.press(id)
    await me.until(async () => (await me.open()).includes(id), true)
    await me.until(async () => (await me.cursor()).in, id)
    await me.wait(100)
    await me.key("Escape")
    await me.until(me.open, [box])
    await me.settle()
    assert.deepEqual(await me.open(), [box])
    assert.deepEqual(await me.cursor(), { on: id, in: box })
    await me.key("Escape")
    await me.until(me.open, [])
    await me.settle()
    assert.deepEqual(await me.cursor(), { on: box })
  })
}
for (const from of ["menu", "picker"]) for (const to of ["dialog", "sheet", "confirm", "card"]) {
  check(`the cursor goes back past a ${from} to its button when the ${to} it opened closes`, { slow: 300 }, async (me) => {
    const id = from + "-to-" + to
    await me.press(id)
    await me.opens(id)
    await me.until(async () => (await me.cursor()).in, id)
    await me.wait(150)
    await me.press(id + "-pick")
    await me.opens(id + "-next")
    await me.settle()
    assert.deepEqual(await me.open(), [id + "-next"])
    assert.equal((await me.cursor()).in, id + "-next")
    await me.key("Escape")
    await me.until(me.open, [])
    await me.settle()
    assert.deepEqual(await me.cursor(), { on: id })
  })
}
check("a box in a card that asks for the cursor has it every time the card opens", {}, async (me) => {
  for (const time of ["first", "second", "third"]) {
    await me.press("writes")
    await me.opens("writes")
    await me.wait(150)
    assert.deepEqual(await me.cursor(), { on: "Words", in: "writes" }, time)
    await me.key("Escape")
    await me.until(me.open, [])
    await me.settle()
    assert.deepEqual(await me.cursor(), { on: "writes" }, time)
  }
})
for (const from of kinds) check(`a box that a pick in a ${from} puts on the page keeps the cursor`, { slow: 300 }, async (me) => {
  await me.press(from + "-reply")
  await me.opens(from + "-reply")
  await me.until(async () => (await me.cursor()).in, from + "-reply")
  await me.wait(150)
  await me.press(from + "-reply-pick")
  await me.until(me.open, [])
  await me.page.keyboard.type("hello", { delay: 60 })
  await me.settle()
  assert.deepEqual(await me.cursor(), { on: from + " reply" })
  assert.equal(await me.page.getByLabel(from + " reply").inputValue(), "hello")
})
for (const [way, leave, on, open] of [
  ["he clicks beside it", async (me) => { const at = await me.page.locator("#details").boundingBox(); await me.page.mouse.click(at.x + 300, at.y + at.height - 10) }, "details", []],
  ["he presses Tab", (me) => me.key("Tab"), "to", ["to"]],
  ["he clicks the next one", (me) => me.press("to"), "to", ["to"]],
  ["he presses Escape", (me) => me.key("Escape"), "body", []],
]) check(`a box with choices beside it is let go of when ${way}`, {}, async (me) => {
  await me.press("from")
  await me.opens("from")
  await me.settle()
  assert.deepEqual(await me.cursor(), { on: "from" })
  await leave(me)
  await me.wait(200)
  await me.until(me.open, open)
  assert.deepEqual(await me.cursor(), { on })
})
for (const kind of kinds) check(`a ${kind} closes on an Escape pressed while it was still opening`, {}, async (me) => {
  const early = await me.page.evaluate(() => performance.now())
  await me.press(kind + "-a")
  await me.opens(kind + "-a")
  await me.settle()
  await me.wait(100)
  await me.page.evaluate((early) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    Object.defineProperty(event, "timeStamp", { value: early })
    document.activeElement.dispatchEvent(event)
  }, early)
  await me.until(me.open, [])
})

/**
 * Opens and closes one of each before the tests. On Linux, WebKit draws without a graphics card, and the first time it draws
 * something new it first compiles how to, which takes seconds on a busy machine. Nothing fades meanwhile, so what is closing
 * stays on the page. Mesa keeps what it compiled in ~/.cache, which leaves the tests' own pages little to wait for.
 */
async function drawOnce(engine) {
  const me = await person(engine, { limit: 60_000 })
  for (const kind of kinds) await during(`${engine}: drawing a ${kind} for the first time`, async () => {
    await me.press(kind + "-a")
    await me.opens(kind + "-a")
    await me.key("Escape")
    await me.until(me.there, [], `the ${kind} leaves the page`)
  })
  await me.page.context().close()
}

describe("the cursor and what opens over the page", { concurrency: Number(process.env.JOBS ?? 6) }, () => {
  before(() => Promise.all(Object.keys(browsers).map((engine) => during(`${engine}: the page drawn on before the tests`, () => drawOnce(engine)))))
  for (const [name, run] of cases) it(name, { timeout: 40_000 }, run)
})
