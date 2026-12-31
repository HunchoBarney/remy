import { createRequire } from "node:module"
import { existsSync, mkdirSync } from "node:fs"
import { basename, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { offset, shiftDate } from "./clock.mjs"
import { repo } from "./cloud.mjs"

const CHROMES = [process.env.REMY_RIG_CHROME, "/usr/bin/google-chrome", "/usr/local/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]

const here = new Set()
/** What people who have already left were looking at: a journey can close their window before it is known to have failed. */
let left = []
const screen = async (me) => {
  const text = await me.page.locator("body").innerText({ timeout: 3_000 }).catch((error) => "nothing could be read: " + error.message)
  return [text.trim().replace(/\s*\n\s*/g, " | ").slice(0, 4_000), ...me.errors.map((error) => "Page error: " + error)].join("\n")
}
/** A journey that fails says what was on screen, because on GitHub nobody can look. */
if (process.env.NODE_TEST_CONTEXT) beforeEach(() => { left = [] })
if (process.env.NODE_TEST_CONTEXT) afterEach(async (journey) => {
  if (journey.passed) return
  const seen = left
  for (const me of here) if (!me.page.isClosed()) {
    const picture = await me.shot(basename(process.argv[1], ".test.mjs") + "-failed").catch(() => "no picture")
    seen.push(picture + "\n" + await screen(me))
  }
  for (const what of seen) console.log("On screen when “" + journey.name + "” failed: " + what)
})

/** Someone at the Mac: one window with Home in it, and their browser for sign-ins. */
export async function person(rig, { width = 1080, height = 720, shots = join(repo, "e2e/shots"), dark = false, headless = true, timezoneId = rig.mac.timeZone, engine = process.env.REMY_RIG_ENGINE ?? "chromium" } = {}) {
  const { chromium, webkit } = createRequire(join(repo, "nodes/mac/Home/package.json"))("playwright")
  const browser = engine === "webkit" ? await webkit.launch({ headless }) : await chromium.launch({ headless, executablePath: CHROMES.find((path) => path && existsSync(path)), args: ["--host-resolver-rules=MAP api.prod.whoop.com ~NOTFOUND", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader"] })
  const context = await browser.newContext({ viewport: { width, height }, timezoneId: timezoneId ?? undefined, colorScheme: dark ? "dark" : "light", deviceScaleFactor: 1 })
  if (offset) await context.addInitScript(shiftDate, offset)
  const errors = []
  const attach = (page) => {
    page.on("pageerror", (error) => errors.push(String(error)))
    page.on("console", (line) => line.type() === "error" && errors.push(line.text()))
    return page
  }
  let page = attach(await context.newPage())
  rig.onQuit(() => page.close())
  await page.goto(rig.url)
  let count = 0
  /** With the shared core on, Home opens as the new app, once it hears so from the Brain. */
  const newApp = async () => {
    const shell = page.locator("[data-shell=next]")
    for (const until = Date.now() + 10_000; rig.mac.online && !rig.mac.features && Date.now() < until;) await page.waitForTimeout(50)
    if (rig.mac.features?.includes("core.v1")) await shell.waitFor()
    return (await shell.count()) > 0
  }
  /** Where the new app keeps what today's app has in its sidebar: an area, then a page inside it. */
  const moved = { Chat: ["Home", "New chat"], Tasks: ["Home", "To-dos"], Activity: ["Home", "What Remy did"], Inbox: ["Mail"], Contacts: ["People"] }
  const area = (name) => page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name, exact: true })
  /** The new app starts a conversation in the shared record, and the answer is its first message from Remy. */
  const askShared = async (text, wait) => {
    const box = page.getByRole("main").getByRole("textbox").first()
    const from = rig.mac.pageFrames.length, started = Date.now()
    await box.fill(text)
    await page.keyboard.press("Enter")
    let pressed = Date.now()
    while (Date.now() - started < wait) {
      const frames = rig.mac.pageFrames.slice(from)
      const sent = frames.find(({ to, message }) => to === "mac" && message.type === "core.change" && message.command.text === text)?.message
      // Enter does nothing until the app has heard who Remy is. The words stay in the box, so press it again.
      if (!sent && Date.now() - pressed > 1_000 && await box.inputValue() === text) {
        await box.press("Enter")
        pressed = Date.now()
      }
      const answer = sent && frames.find(({ to, message }) => to === "page" && message.id === sent.id)
      if (answer?.message.type === "error") return { text: answer.message.error, refused: true, ms: answer.at - started }
      const log = sent?.command.thread ?? answer?.message.made
      const previous = log && rig.mac.pageFrames.slice(0, from).reduce((seq, { to, message }) =>
        to === "page" && Array.isArray(message.events) ? message.events.reduce((last, event) => event.log === log ? Math.max(last, event.seq) : last, seq) : seq, 0)
      const said = log && frames.flatMap(({ to, at, message }) => to === "page" && Array.isArray(message.events) ? message.events.map((event) => ({ at, event })) : [])
        .find(({ event }) => event.log === log && event.seq > previous && event.body.type === "message" && event.body.from === "agent")
      if (said) return { text: said.event.body.text, ms: said.at - started }
      await page.waitForTimeout(50)
    }
    throw new Error("Remy didn't answer “" + text + "” within " + wait / 1000 + " s")
  }
  const me = {
    browser, context, errors, get page() { return page },
    async shot(name) { mkdirSync(shots, { recursive: true }); const path = join(shots, String(++count).padStart(2, "0") + "-" + name + ".png"); await page.screenshot({ path }); return path },
    text: () => page.locator("body").innerText(),
    async sees(what, timeout = 10_000) { const started = Date.now(); await page.getByText(what).first().waitFor({ state: "visible", timeout }); return Date.now() - started },
    async click(name) { await page.getByRole("button", { name }).or(page.getByRole("link", { name })).first().click() },
    /** Types a request and waits until Remy has answered it; returns the answer and how long it took. */
    async ask(text, { wait = 30_000 } = {}) {
      if (await newApp()) return askShared(text, wait)
      const box = page.getByPlaceholder("Ask Remy").or(page.getByRole("textbox", { name: "Ask Remy" })).first()
      const from = rig.mac.pageFrames.length
      const started = Date.now()
      await box.click()
      await box.fill(text)
      await page.keyboard.press("Enter")
      const asked = () => rig.mac.pageFrames.slice(from).find(({ to, message }) => to === "mac" && message.type === "request" && message.text === text)?.message.id
      while (Date.now() - started < wait) {
        const id = asked()
        const turns = rig.mac.pageFrames.slice(from).filter(({ to, message }) => to === "page" && message.type === "turn" && message.turn.who === "remy")
        const reply = id && rig.mac.frames.find(({ to, message }) => to === "mac" && message.type === "reply" && message.id === id)
        const refused = id && rig.mac.pageFrames.slice(from).find(({ to, message }) => to === "page" && message.type === "error" && message.id === id)
        const turn = id && turns.find(({ message }) => message.turn.id === id + ".remy" || (reply && message.turn.text === reply.message.text))
        if (turn) return { text: turn.message.turn.text, turn: turn.message.turn, ms: turn.at - started }
        if (refused) return { text: refused.message.error, refused: true, ms: refused.at - started }
        await page.waitForTimeout(50)
      }
      throw new Error("Remy didn't answer “" + text + "” within " + wait / 1000 + " s")
    },
    /** Goes to a place by its name in today's app, in whichever app is open. */
    async go(name) {
      if (!(await newApp())) return page.getByRole("navigation").getByText(name, { exact: true }).first().click()
      const [first, inside] = moved[name] ?? [name]
      await area(first).click()
      if (inside) await page.getByRole("button", { name: inside }).first().click()
    },
    async reopen() { await page.close(); page = attach(await context.newPage()); await page.goto(rig.url) },
    /** What the person does on the sign-in page Remy opened: allow it, cancel it, or just look. */
    async signInPage(answer = "allow") {
      const tab = await context.newPage()
      await tab.goto(rig.opened.at(-1))
      if (answer) await tab.locator("#" + answer).click()
      const text = await tab.locator("body").innerText()
      await tab.close()
      return text
    },
    async close() {
      here.delete(me)
      if (process.env.NODE_TEST_CONTEXT && !page.isClosed()) left.push("(just before the window closed)\n" + await screen(me))
      await browser.close()
    },
  }
  here.add(me)
  return me
}
