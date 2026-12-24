import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"
let rig, me
const until = async (what, look) => { for (let t = 0; t < 200; t++) { const f = await look(); if (f) return f; await new Promise((d) => setTimeout(d, 50)) } assert.fail(what) }
before(async () => {
  rig = await startRig({ core: true, connected: ["linear"], brainVars: { RUNNERS: "on" } })
  const runner = new Runner(rig.mac); rig.mac.runner = runner; runner.write = (m) => rig.mac.write(m)
  rig.mac.setOnline(false); await until("on", () => !rig.mac.features); rig.mac.setOnline(true)
  await until("off", () => rig.mac.features?.includes("runner.v1")); runner.hello()
  me = await person(rig)
})
after(async () => { await me?.close(); await rig?.stop() })
test("gap", { timeout: 1500000 }, async () => {
  const page = me.page, main = page.getByRole("main")
  await me.go("Create")
  await page.evaluate(() => {
    const real = window.setTimeout; window.hold = 0; window.timers = []
    window.setTimeout = (fn, ms, ...rest) => {
      if (!ms && /dispatchEvent/.test(String(fn))) { const at = performance.now(); return real(() => { window.timers.push([at, performance.now()]); fn() }, window.hold) }
      return real(fn, ms, ...rest)
    }
  })
  await page.evaluate(() => {
    window.log = []; const t0 = performance.now()
    const n = (e) => e?.closest?.("[data-slot=popover-content]") ? "in:" + (e.closest("[data-slot=popover-content]").getAttribute("aria-label") || "repos") + ":" + e.tagName : e?.getAttribute?.("aria-label") || (e?.innerText || e?.nodeName || "").slice(0, 20)
    for (const type of ["keydown", "pointerdown", "pointerup", "click", "focusin", "focusout"]) document.addEventListener(type, (e) => window.log.push([Math.round(performance.now() - t0), type, n(e.target)].join(" ")), true)
    new MutationObserver((ms) => { for (const m of ms) { for (const [k, list] of [["+", m.addedNodes], ["-", m.removedNodes]]) for (const x of list) { const c = x.querySelector?.("[data-slot=popover-content]"); if (c) window.log.push([Math.round(performance.now() - t0), k + "popover", c.innerText.slice(0, 20).replace(/\n/g, "/")].join(" ")) }
      if (m.type === "attributes" && m.target.dataset?.slot === "popover-content") window.log.push([Math.round(performance.now() - t0), "state=" + m.target.dataset.state, m.target.innerText.slice(0, 20).replace(/\n/g, "/")].join(" ")) } }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"] })
  })
  const name = main.getByRole("textbox", { name: "Project name" })
  if (!await name.count()) { await main.getByRole("button", { name: /^Project|notes-api/ }).first().click(); await page.getByRole("option", { name: "New project" }).click() }
  await name.fill("Northstar"); await name.press("Enter")
  await main.getByRole("button", { name: "Northstar", exact: true }).waitFor()

  const cdp = await page.context().newCDPSession(page)
  const main_ = main, trigger = main_.getByRole("button", { name: /^(A team|Remy)$/ })
  // the gap a press has to fit in: from the first picker leaving the page to the focus going back to its button
  const cycle = async ({ hold = 0, press, held = 0, rate = 1 }) => {
    await page.evaluate((h) => { window.hold = h; window.timers.length = 0 }, hold)
    await main_.getByRole("button", { name: "Repositories" }).click()
    await page.getByText("Repositories", { exact: true }).waitFor(); await page.waitForTimeout(250)
    const b = await trigger.boundingBox()
    await page.evaluate(() => { window.log.length = 0 })
    await page.keyboard.press("Escape")
    if (press !== undefined) {
      await page.waitForFunction(() => window.log.some((l) => l.includes("-popover")), null, { polling: "raf" })
      if (press) await page.waitForTimeout(press)
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); if (held) await page.waitForTimeout(held); await page.mouse.up()
    }
    await page.waitForTimeout(700 + hold)
    const log = await page.evaluate(() => window.log.slice())
    const at = (re) => { const l = log.find((x) => re.test(x)); return l ? Number(l.split(" ")[0]) : null }
    const open = await page.getByRole("option", { name: "Remy" }).count()
    const timer = await page.evaluate(() => window.timers.slice())
    await page.keyboard.press("Escape"); await page.waitForTimeout(400 + hold)
    if (await page.getByRole("option", { name: "Remy" }).count()) { await page.keyboard.press("Escape"); await page.waitForTimeout(300) }
    return { open: !!open, gap: at(/focusin Repositories/) - at(/-popover/), wait: timer[0] ? Math.round(timer[0][1] - timer[0][0]) : null, log }
  }
  for (const rate of []) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate })
    const gaps = []; for (let i = 0; i < 15; i++) gaps.push(await cycle({}))
    console.log(`GAP cpu/${rate}: ms ${gaps.map((g) => g.gap).sort((a, b) => a - b).join(" ")} | timer wait ${gaps.map((g) => g.wait).sort((a, b) => a - b).join(" ")}`)
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 })
  for (const [hold, held] of [[0, 0], [0, 60], [150, 0], [150, 60], [300, 60]]) {
    let lost = 0, last; for (let i = 0; i < 10; i++) { const r = await cycle({ hold, press: 0, held }); if (!r.open) { lost++; last = r.log } }
    console.log(`PRESS focus held back ${hold} ms, button down ${held} ms: closed by itself ${lost} of 10`); if (last && hold === 150) console.log("  " + JSON.stringify(last))
  }
})
