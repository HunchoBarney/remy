import { createRequire } from "node:module"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { repo } from "./cloud.mjs"

const CHROMES = [process.env.REMY_RIG_CHROME, "/usr/bin/google-chrome", "/usr/local/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]

/** Someone at the Mac: one window with Home in it, and their browser for sign-ins. */
export async function person(rig, { width = 1080, height = 720, shots = join(repo, "e2e/shots"), dark = false, headless = true } = {}) {
  const { chromium } = createRequire(join(repo, "nodes/mac/Home/package.json"))("playwright")
  const browser = await chromium.launch({ headless, executablePath: CHROMES.find((path) => path && existsSync(path)), args: ["--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader"] })
  const context = await browser.newContext({ viewport: { width, height }, timezoneId: rig.mac.timeZone, colorScheme: dark ? "dark" : "light", deviceScaleFactor: 1 })
  const errors = []
  const attach = (page) => {
    page.on("pageerror", (error) => errors.push(String(error)))
    page.on("console", (line) => line.type() === "error" && errors.push(line.text()))
    return page
  }
  let page = attach(await context.newPage())
  await page.goto(rig.url)
  let count = 0
  const me = {
    browser, context, errors, get page() { return page },
    async shot(name) { mkdirSync(shots, { recursive: true }); const path = join(shots, String(++count).padStart(2, "0") + "-" + name + ".png"); await page.screenshot({ path }); return path },
    text: () => page.locator("body").innerText(),
    async sees(what, timeout = 10_000) { const started = Date.now(); await page.getByText(what).first().waitFor({ state: "visible", timeout }); return Date.now() - started },
    async click(name) { await page.getByRole("button", { name }).or(page.getByRole("link", { name })).first().click() },
    /** Types a request and waits until Remy has answered it; returns the answer and how long it took. */
    async ask(text, { wait = 30_000 } = {}) {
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
    async go(name) { await page.getByRole("navigation").getByText(name, { exact: true }).first().click() },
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
    close: () => browser.close(),
  }
  return me
}
