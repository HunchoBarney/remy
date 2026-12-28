import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const QUERY = "Harbour"
const FROM = { name: "Sample Sender", email: "sender@example.org" }
const keyOf = row => row.account + ":" + row.id
const bodyOf = row => "Synthetic message body " + row.id
const paints = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const viewport = list => list.evaluate(el => {
  const bounds = el.getBoundingClientRect()
  const rows = [...el.querySelectorAll("[role=listitem][data-key]")].flatMap(row => {
    const rect = row.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
      ? [{ key: row.dataset.key, top: rect.top - bounds.top, height: rect.height }] : []
  })
  return { top: el.scrollTop, rows }
})

test("Mail keeps its place and the next conversation across area switches", async (t) => {
  const rig = await startRig({ next: true, connected: ["gmail"] })
  t.after(() => rig.stop())
  const { mac } = rig
  for (let i = 0; i < 200 && !mac.features; i++) await delay(50)
  assert.ok(mac.features?.includes("mail.v1"), "Mail was not offered to the app")
  const { accounts } = await mac.ask({ type: "mail.accounts" })
  assert.equal(accounts?.length, 1, "expected one synthetic mailbox")
  const account = accounts[0].key
  const row = i => ({
    account, id: "return-" + i, subject: (i % 3 === 0 ? QUERY : "Meadow") + " note " + i,
    people: [FROM], snippet: "Synthetic inbox note", at: Date.UTC(2026, 11, 20, 20) - i * 1_000,
    unread: false, starred: false, labels: ["INBOX"], messages: ["message-" + i],
  })
  const inbox = Array.from({ length: 240 }, (_, i) => row(i + 1))
  const added = row(0)

  for (const [name, query, other] of [["Inbox", "", "Home"], ["Search", QUERY, "Calendar"]]) {
    await t.test(name, async (t) => {
      const receive = mac.receive
      const matches = query ? inbox.filter(row => row.subject.startsWith(query)) : inbox
      const byID = new Map([added, ...inbox].map(row => [row.id, row]))
      let hold = false, pending, arrived = false
      const reply = (id, rows) => mac.send({ type: "mail.page", id, page: { account, rows }, left: 0 })
      mac.receive = function (message) {
        const { type, id, view, thread } = message
        if (type === "mail.list") {
          const active = query ? view.query === query : view.label === "INBOX" && !view.query
          if (active && hold) { pending = id; return }
          const rows = view.query === QUERY ? inbox.filter(row => row.subject.startsWith(QUERY)) : view.label === "INBOX" && !view.query ? inbox : []
          return reply(id, arrived && active ? [added, ...rows] : rows)
        }
        const found = type === "mail.thread" && byID.get(thread)
        if (!found) return receive.call(this, message)
        const { subject, labels, messages: [msg], at, snippet } = found
        return mac.send({ type: "mail.thread", id, thread: {
          id: thread, account, subject, labels,
          messages: [{ id: msg, from: FROM, to: [], cc: [], at, labels, snippet, text: bodyOf(found), files: [] }],
        } })
      }

      let me
      try {
        me = await person(rig, { width: 1263, height: 686, dark: true })
        const { page } = me
        const list = page.locator("[data-mail-list]")
        const search = page.getByRole("textbox", { name: "Search mail" })
        const reader = page.locator("[data-mail-reader]")
        const rail = page.getByRole("navigation", { name: "Areas" })
        const count = n => list.getByText(n + " conversations", { exact: true })
        const confirmOpen = async row => {
          await reader.getByText(bodyOf(row), { exact: true }).waitFor()
          assert.equal(await reader.getAttribute("aria-label"), row.subject)
        }
        const back = async () => { await me.go("Mail"); await list.waitFor(); await paints(page) }
        const away = async () => { await me.go(other); await list.waitFor({ state: "hidden" }) }
        const wheel = async (dy) => {
          const box = await list.boundingBox()
          const top = await list.evaluate(el => el.scrollTop)
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
          await page.mouse.wheel(0, dy)
          await page.waitForFunction(top => document.querySelector("[data-mail-list]")?.scrollTop > top, top)
        }
        const kept = async (before, label, shift = 0) => {
          const after = await viewport(list)
          assert.deepEqual(after, { top: before.top + shift, rows: before.rows }, label)
          assert.equal(await search.inputValue(), query, label + ": query")
          t.diagnostic(label + ": " + before.top + " -> " + after.top + " px; first row " + after.rows[0].key)
        }

        await back()
        await count(inbox.length).waitFor()
        if (query) { await search.fill(query); await search.press("Enter"); await count(matches.length).waitFor() }

        await wheel(query ? 1_935 : 5_970)
        await paints(page)
        const deep = await viewport(list)
        assert.ok(deep.top > 1_500 && deep.rows.length > 4, "the mailbox needs a deep, populated viewport")
        const index = matches.findIndex(row => keyOf(row) === deep.rows[3].key)
        assert.ok(index > 0 && index < matches.length - 1)
        const open = matches[index], next = matches[index + 1]
        const button = list.getByRole("button", { name: new RegExp(", " + open.subject + ",") })
        await button.click()
        await confirmOpen(open)
        assert.equal(await button.getAttribute("aria-current"), "true")

        const settled = await viewport(list)
        await away()
        await back()
        await kept(settled, "settled return")
        await confirmOpen(open)

        const target = await rail.getByRole("button", { name: other, exact: true }).boundingBox()
        await wheel(139)
        const quick = await viewport(list)
        await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2)
        await list.waitFor({ state: "hidden" })
        assert.ok(quick.top > settled.top && quick.rows.length > 4, "the wheel moved before leaving")
        await back()
        await kept(quick, "quick leave after wheel")
        await confirmOpen(open)

        await wheel(715)
        await paints(page)
        const scrolled = await viewport(list)
        assert.ok(scrolled.top > quick.top && scrolled.rows.length > 4 && !scrolled.rows.some(row => row.key === keyOf(open)), "the open conversation is offscreen")
        await confirmOpen(open)
        hold = true
        await page.clock.setFixedTime(await page.evaluate(() => Date.now() + 10_000))
        await page.evaluate(() => window.dispatchEvent(new Event("focus")))
        for (let i = 0; i < 150 && !pending; i++) await delay(20)
        assert.ok(pending, "the Mail focus refresh requested the active list")
        await away()
        hold = false
        arrived = true
        reply(pending, [added, ...matches])
        await count(matches.length + 1).waitFor({ state: "attached" })
        await back()
        await kept(scrolled, "return after new mail above the viewport", scrolled.rows[0].height)
        await confirmOpen(open)

        await page.keyboard.press("ArrowDown")
        await confirmOpen(next)
        t.diagnostic("ArrowDown: " + open.id + " -> " + next.id)
      } finally {
        try { await me?.close() } finally { mac.receive = receive }
      }
    })
  }
})
