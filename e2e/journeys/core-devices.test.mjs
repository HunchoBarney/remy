import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { addPc, connectMac, Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }

test("Devices shows queued, working and failed tasks, Chat answers mid-run, and focus follows tasks in both window sizes", async (t) => {
  const name = "開発室" + "NorthwestBuildHost".repeat(3)
  const folder = "長い名前" + "UnbrokenWorkspace".repeat(8)
  const first = "確認" + "UnbrokenTaskTitle".repeat(9)
  const second = "点検" + "AnotherUnbrokenTaskTitle".repeat(7)
  const third = "Check the archive"
  const reason = "The test fixture is missing."
  const devicesRig = await startRig({ core: true, owner: true, brainVars: { RUNNERS: "on" } })
  const deviceMac = devicesRig.makeMac("layout")
  let pc, who
  try {
    await connectMac(devicesRig.mac)
    const get = (query) => devicesRig.mac.ask({ type: "core.get", query })
    await deviceMac.signIn((await devicesRig.invite()).code)
    const write = deviceMac.write.bind(deviceMac)
    deviceMac.write = (message) => write(message.type === "hello" ? { ...message, device: { kind: "mac", name: "Mac", computer: name } } : message)
    const helper = deviceMac.runner = Object.assign(new Runner(deviceMac), { name, folders: [{ folder: "layout-fixture", name: folder }] })
    await deviceMac.start()
    await until("layout Mac never joined", () => deviceMac.features?.includes("runner.v1"))
    helper.hello()
    const id = await until("no managed route", async () => (await get({ op: "list", kind: "runner" })).changes.find(({ object }) => object.name === name && object.codex === "managed")?.object.id)
    const project = await until("no layout project", async () => (await get({ op: "list", kind: "project" })).changes.find(({ object }) => object.folders.some((f) => f.runner === id && f.folder === "layout-fixture"))?.object.id)
    who = await person(devicesRig, { width: 1263, height: 686, dark: true })
    const page = who.page
    await who.go("Devices")
    await page.getByRole("button", { name: "Add a device", exact: true }).and(page.locator(":enabled")).waitFor()
    pc = await addPc(devicesRig, "Studio PC")
    const device = page.getByRole("navigation", { name: "Your devices" }).getByRole("button").filter({ hasText: name })
    await device.click()
    const group = (label) => page.getByRole("region", { name: label, exact: true })
    const active = (title) => group("Active tasks").getByRole("button").filter({ hasText: title })
    const recent = (title) => group("Recent tasks").getByRole("button").filter({ hasText: title })
    const focused = (row) => row.and(page.locator(":focus"))
    const heading = page.getByRole("heading", { name: "Mac (" + name + ")", exact: true })
    const folderLabel = group("Folders").getByText(folder, { exact: true })
    await folderLabel.waitFor()
    assert.ok(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))

    const begin = async (title) => {
      const { made, error } = await devicesRig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "thread.create", runner: id, project, title, text: title } })
      assert.ok(made, error)
      return made
    }
    const started = (id) => until("the Mac never started " + id, () => helper.started.find((run) => run.thread === id))
    const one = await started(await begin(first))
    const two = await started(await begin(second))
    const three = await begin(third)
    const waiting = active(third).getByText("Waiting for other work on " + name + " to finish.", { exact: true })
    await waiting.waitFor()
    const working = (title) => active(title).getByText("Working", { exact: true })
    await working(first).waitFor()
    await working(second).waitFor()
    assert.equal(helper.started.length, 2)

    await who.go("Chat")
    const main = page.getByRole("main")
    await main.getByRole("textbox", { name: "Ask Remy", exact: true }).fill("Thanks for the update.")
    await main.getByRole("button", { name: "Send", exact: true }).click()
    const conversation = () => main.getByRole("log", { name: "Conversation" })
    await conversation().getByText("You're welcome.", { exact: true }).waitFor()

    await who.go("Devices")
    await device.click()
    await working(first).waitFor()
    await working(second).waitFor()
    await waiting.waitFor()
    assert.equal(helper.started.length, 2, "the queued task must not start before a slot opens")

    const fits = async (label, width) => {
      await label.waitFor()
      const measure = () => label.evaluate((el) => {
        const { left, right } = el.getBoundingClientRect()
        const { left: paneLeft, right: paneRight } = el.closest('[data-shell="devices"]').getBoundingClientRect()
        const text = document.createRange()
        text.selectNodeContents(el)
        const lines = [...text.getClientRects()].map(({ left, right }) => [left, right])
        return { left, right, paneLeft, paneRight, viewport: innerWidth, client: el.clientWidth, scroll: el.scrollWidth, lines }
      })
      const settled = (m) => m.viewport === width && m.left >= m.paneLeft - 1 && m.right <= Math.min(m.paneRight, width) + 1 &&
        m.scroll <= m.client + 1 && (width !== 392 || m.lines.length > 1) &&
        m.lines.every(([left, right]) => left >= m.left - 1 && right <= m.right + 1)
      const end = Date.now() + 2_000
      let m = await measure()
      while (!settled(m) && Date.now() < end) {
        await label.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)))
        m = await measure()
      }
      assert.ok(settled(m), "name or title did not fit at " + width + "px: " + await label.textContent() + " " + JSON.stringify(m))
    }
    await fits(heading, 1263)
    await fits(folderLabel, 1263)
    await fits(active(first).getByText(first, { exact: true }), 1263)
    await active(first).focus()
    await focused(active(first)).waitFor()
    const releaseNotices = await page.evaluateHandle(() => {
      const { setTimeout, clearTimeout } = window
      const due = new Map()
      let holding = true, scheduled = 0
      window.setTimeout = (close, delay, ...args) => {
        if (typeof close !== "function" || !Function.prototype.toString.call(close).includes(".onAutoClose")) {
          return setTimeout(close, delay, ...args)
        }
        scheduled++
        const expire = () => close(...args)
        const timer = setTimeout(() => {
          if (holding) due.set(timer, expire)
          else expire()
        }, delay)
        return timer
      }
      window.clearTimeout = (timer) => { due.delete(timer); clearTimeout(timer) }
      return () => {
        holding = false
        Object.assign(window, { setTimeout, clearTimeout })
        for (const expire of due.values()) expire()
        due.clear()
        return scheduled
      }
    })
    helper.report(one.run, { type: "state", state: "failed", reason })
    const outcome = "Failed · " + reason
    const failed = group("Recent tasks").getByRole("button", { name: first + " " + outcome, exact: true })
    await failed.getByText(outcome, { exact: true }).waitFor()
    await focused(failed).waitFor()

    const liveNotice = "[data-sonner-toast][data-mounted=true][data-visible=true]:not([data-removed=true])"
    const notices = page.locator(liveNotice)
    const noticeBounds = async (title) => {
      const notice = notices
        .filter({ has: page.getByText(title, { exact: true }) })
      await notice.getByRole("button", { name: "Open", exact: true }).click({ trial: true })
      return notice.evaluate((el, selector) => {
        const devices = document.querySelector('[data-shell="devices"] nav[aria-label="Your devices"]').closest("aside").parentElement
        const stack = [...el.parentElement.querySelectorAll(selector)]
        return { width: innerWidth, height: innerHeight, devicesBottom: devices.getBoundingClientRect().bottom, noticeTop: Math.min(...stack.map((item) => item.getBoundingClientRect().top)), notices: stack.length }
      }, liveNotice)
    }
    const wide = await noticeBounds(first)
    const pickDevices = async (stack) => {
      const list = page.getByRole("navigation", { name: "Your devices" })
      assert.ok(await page.getByRole("button", { name: "Add a device", exact: true }).isEnabled(), "exercise the online device list")
      const measure = (row) => row.evaluate((el, selector) => {
        const box = el.getBoundingClientRect(), list = el.closest("nav")
        const clip = list.getBoundingClientRect()
        const visible = Math.max(0, Math.min(box.bottom, clip.top + list.clientHeight) - Math.max(box.top, clip.top))
        const notices = document.querySelectorAll(selector).length
        return { width: innerWidth, listHeight: list.clientHeight, rowHeight: box.height, visible, notices }
      }, liveNotice)
      const before = await measure(device)
      t.diagnostic("Device list before selection: " + JSON.stringify(before))
      assert.equal(before.notices, stack)
      assert.ok(before.listHeight >= before.rowHeight, "Your devices must have room for a complete device row while notices are up.")
      assert.ok(before.visible >= before.rowHeight - 1, "the focused or selected device remains visible when notices arrive")
      const other = list.getByRole("button").filter({ has: page.getByText("This Mac", { exact: true }) })
      const windows = list.getByRole("button").filter({ hasText: pc.name })
      for (const row of [other, windows, device]) {
        await row.click()
        await row.and(page.locator('[aria-current="true"]')).waitFor()
        const picked = await measure(row)
        t.diagnostic("Selected device row: " + JSON.stringify(picked))
        assert.equal(picked.notices, stack)
        assert.ok(picked.visible >= picked.rowHeight - 1, "the selected device row must be visible, not just in the DOM")
      }
    }
    await pickDevices(1)
    await failed.click()
    await conversation().getByText(first, { exact: true }).waitFor()
    await who.go("Devices")
    await device.click()

    const last = await started(three)
    await working(third).waitFor()
    await page.setViewportSize({ width: 392, height: 686 })
    await fits(heading, 392)
    await fits(folderLabel, 392)
    await fits(active(second).getByText(second, { exact: true }), 392)
    await fits(failed.getByText(first, { exact: true }), 392)
    await failed.getByText(outcome, { exact: true }).waitFor()
    await active(second).focus()
    await focused(active(second)).waitFor()
    helper.report(two.run, { type: "state", state: "done" })
    await recent(second).getByText("Done", { exact: true }).waitFor()
    await focused(recent(second)).waitFor()

    await device.focus()
    await focused(device).waitFor()
    helper.report(last.run, { type: "message", text: "Archive checked." }, { type: "state", state: "done" })
    await recent(third).getByText("Done", { exact: true }).waitFor()
    await focused(device).waitFor()
    await group("Active tasks").waitFor({ state: "hidden" })
    const narrow = await noticeBounds(third)
    t.diagnostic("Live completion notices: " + JSON.stringify({ wide, narrow }))
    assert.deepEqual([[wide.width, wide.height], [narrow.width, narrow.height]], [[1263, 686], [392, 686]])
    assert.ok(wide.devicesBottom <= wide.noticeTop && narrow.devicesBottom <= narrow.noticeTop,
      "Completion notices must leave both Devices panes above the stack.")
    await pickDevices(3)
    assert.equal(await notices.count(), 3, "open the recent task under three live completion notices")
    await recent(third).click()
    await conversation().getByText("Archive checked.", { exact: true }).waitFor()
    assert.equal(await notices.count(), 3, "all three notices stay live while the recent task opens")
    assert.ok(await releaseNotices.evaluate((release) => release()) >= 3, "hold Sonner's auto-close callbacks")
    await page.locator("[data-sonner-toast]").first().waitFor({ state: "detached" })
    assert.equal(pc.started.length, 0)
  } finally {
    pc?.close()
    await deviceMac.stop()
    await who?.close()
    await devicesRig.stop()
  }
})
