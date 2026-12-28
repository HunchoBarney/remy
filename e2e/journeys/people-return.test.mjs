import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const cards = Array.from({ length: 600 }, (_, i) => ({
  id: "fixture-" + i,
  name: i < 2 ? "Sample Aoki" : ["Jo Sample", "李 雨 Sample", "Aleksandra Wiśniewska-Kowalczyk Sample"][i - 2] ?? `Sample Rivera ${i}`,
  organization: "",
  title: i === 0 ? "Book buyer" : i === 1 ? "Pier manager" : "",
  emails: i === 2 ? [] : [i === 4 ? "aleksandra.wisniewska-kowalczyk@northwind-industries-holdings.example.org" : `person-${i}@example.org`],
  phones: [],
}))

const paints = (page) => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const scroll = list => list.evaluate(el => el.scrollTop)
const visibleRows = list => list.getByRole("option").count()

test("People keeps the place in a long list when another area covers it", async (t) => {
  const rig = await startRig({ next: true })
  let me
  try {
    const mac = rig.mac, receive = mac.receive.bind(mac)
    const reads = []
    let entries = cards, delayed = false
    const reply = (id) => mac.send({ type: "contacts.mac", id, status: "ready", entries })
    mac.receive = (message) => {
      if (message.type !== "contacts.mac") return receive(message)
      reads.push(message.id)
      if (!delayed) reply(message.id)
    }

    me = await person(rig, { width: 1263, height: 686, dark: true })
    const { page } = me
    await me.go("Contacts")
    await page.getByRole("button", { name: "Show Mac Contacts" }).click()
    const area = page.locator("[data-shell=contacts]")
    const list = area.getByRole("listbox", { name: "Contacts" })
    const query = area.getByRole("textbox", { name: "Find a contact" })
    const details = area.getByRole("region", { name: "Contact details" })
    const refresh = area.getByRole("button", { name: "Refresh Mac Contacts" })
    await refresh.waitFor()
    const first = await visibleRows(list)
    assert.equal(await scroll(list), 0)
    assert.ok(first > 0 && first < cards.length)
    await page.evaluate(() => {
      const receive = window.remy.receive.bind(window.remy)
      window.remy.receive = (frame) => {
        receive(frame)
        if (frame.type === "contacts.mac") window.peopleRefresh = frame.id
      }
    })

    const far = async () => {
      await list.evaluate(el => { el.scrollTop = 5_500 })
      await paints(page)
      assert.equal(await scroll(list), 5_500)
    }
    const away = async () => { await me.go("Home"); await list.waitFor({ state: "hidden" }) }
    const back = async () => { await me.go("Contacts"); await list.waitFor(); await paints(page) }
    await far()
    const before = await list.evaluate(el => (window.peopleRows = [...el.querySelectorAll("[role=option]")]).length)
    await away()
    await back()
    const plain = await scroll(list)
    const returned = await visibleRows(list)
    const reused = await list.evaluate(el => [...el.querySelectorAll("[role=option]")].filter(row => window.peopleRows.includes(row)).length)

    await query.fill("sample")
    const matches = list.getByRole("option", { name: /^Sample Aoki(?:,|$)/ })
    await matches.last().waitFor()
    assert.equal(await matches.count(), 2)
    await matches.first().click()
    await details.getByText("Book buyer", { exact: true }).waitFor()
    await matches.last().click()
    await details.getByText("Pier manager", { exact: true }).waitFor()
    await far()
    await away()
    await back()
    const searched = await scroll(list)
    assert.equal(await query.inputValue(), "sample")
    await details.getByText("Pier manager", { exact: true }).waitFor()
    assert.equal(reads.length, 1)

    const cache = "remy.home.people"
    const refreshReply = async (next, hidden = false, savedName) => {
      const count = reads.length
      delayed = true
      await refresh.click()
      await page.waitForFunction(() => document.querySelector("[aria-label='Refresh Mac Contacts']")?.disabled)
      if (hidden) await away()
      entries = next
      delayed = false
      assert.equal(reads.length, count + 1)
      const id = reads.at(-1)
      reply(id)
      await page.waitForFunction(id => window.peopleRefresh === id, id)
      if (savedName) await page.waitForFunction(({ key, name }) => localStorage.getItem(key)?.includes(name), { key: cache, name: savedName })
      if (hidden) await back()
      assert.equal(reads.length, count + 1)
      return scroll(list)
    }
    await far()
    const unchanged = await refreshReply(cards, true)
    await details.getByText("Pier manager", { exact: true }).waitFor()
    await far()
    const changed = cards.map((card, i) => i === 1 ? { ...card, title: "Harbour manager" } : card)
    const updated = await refreshReply(changed, true)
    await details.getByText("Harbour manager", { exact: true }).waitFor()
    assert.equal(await query.inputValue(), "sample")

    const selection = () => list.evaluate(el => {
      const active = el.getAttribute("aria-activedescendant")
      const selected = el.querySelector('[role="option"][aria-selected="true"]')
      const row = selected?.getBoundingClientRect()
      const top = el.getBoundingClientRect().top + el.clientTop
      return {
        offset: el.scrollTop,
        max: el.scrollHeight - el.clientHeight,
        name: selected?.getAttribute("aria-label") ?? null,
        active: active !== null && active === selected?.id,
        inView: !!row && row.top >= top - 1 && row.bottom <= top + el.clientHeight + 1,
      }
    })
    const chosenInView = ({ active, inView }) => active && inView
    await area.getByRole("button", { name: "Clear search" }).click()
    assert.equal(await query.inputValue(), "")
    await list.evaluate(el => { el.scrollTop = 0 })
    await paints(page)
    const firstName = await list.evaluate(el => el.querySelector("[role=option]")?.getAttribute("aria-label"))
    const topChoice = list.getByRole("option", { name: /^Sample Aoki(?:,|$)/ })
    await topChoice.last().click()
    await details.getByText("Harbour manager", { exact: true }).waitFor()
    await paints(page)
    const beforeRename = await selection()
    assert.ok(chosenInView(beforeRename))
    assert.match(beforeRename.name, /^Sample Aoki/)

    const rename = changed.map((card, i) => i === 1 ? { ...card, name: "Zulu Sample", title: "Cove manager" } : card)
    await refreshReply(rename)
    await details.getByText("Cove manager", { exact: true }).waitFor()
    await paints(page)
    const visibleRename = await selection()

    await far()
    const samePlace = rename.map((card, i) => i === 1 ? { ...card, title: "Dune manager" } : card)
    await refreshReply(samePlace)
    await details.getByText("Dune manager", { exact: true }).waitFor()
    await paints(page)
    const visibleSamePlace = await selection()

    await list.press("Home")
    await paints(page)
    const keyboard = await selection()

    await topChoice.first().click()
    await details.getByText("Book buyer", { exact: true }).waitFor()
    await paints(page)
    const beforeHiddenRename = await selection()
    assert.ok(chosenInView(beforeHiddenRename))
    const secondRename = samePlace.map((card, i) => i === 0 ? { ...card, name: "Zzz Sample", title: "Quay buyer" } : card)
    const hiddenRenameOffset = await refreshReply(secondRename, true, "Zzz Sample")
    await details.getByText("Quay buyer", { exact: true }).waitFor()
    const hiddenRename = await selection()

    await list.evaluate(el => { el.scrollTop = 17_800 })
    await paints(page)
    const retained = list.getByRole("option", { name: /^Sample Rivera 450(?:,|$)/ })
    await retained.click()
    await details.getByText("Sample Rivera 450", { exact: true }).waitFor()
    await paints(page)
    const beforeShrink = await selection()
    assert.ok(chosenInView(beforeShrink))
    assert.match(beforeShrink.name, /^Sample Rivera 450(?:,|$)/)

    await refreshReply(secondRename.slice(300))
    await page.waitForFunction(max => {
      const el = document.querySelector("[data-shell=contacts] [data-contact-list]")
      return el && el.scrollHeight - el.clientHeight < max
    }, beforeShrink.max)
    await details.getByText("Sample Rivera 450", { exact: true }).waitFor()
    await paints(page)
    const shrunk = await selection()

    t.diagnostic(JSON.stringify({ first, before, returned, reused, plain, searched, unchanged, updated, reads: reads.length }))
    t.diagnostic(JSON.stringify({ beforeRename, visibleRename, visibleSamePlace, keyboard, beforeHiddenRename, hiddenRename }))
    t.diagnostic(JSON.stringify({ beforeShrink, shrunk }))

    assert.ok(await page.evaluate(key => localStorage.getItem(key)?.includes("Sample Rivera 450"), cache))
    await away()
    entries = []
    mac.send({ type: "snapshot.clear" })
    await page.waitForFunction(key => localStorage.getItem(key) === null, cache)
    await me.go("Contacts")
    await area.waitFor()
    assert.equal(await area.getByRole("option", { name: /Sample(?: Rivera)?|Zzz Sample/ }).count(), 0)
    assert.deepEqual(me.errors, [])
    assert.deepEqual({ plain, searched, unchanged, updated }, { plain: 5_500, searched: 5_500, unchanged: 5_500, updated: 5_500 })
    assert.equal(visibleSamePlace.offset, 5_500)
    assert.equal(visibleSamePlace.active, false)
    assert.equal(keyboard.offset, 0)
    assert.equal(keyboard.name, firstName)
    assert.ok(chosenInView(keyboard))
    assert.equal(hiddenRenameOffset, beforeHiddenRename.offset)
    assert.equal(hiddenRename.active, false)
    assert.ok(chosenInView(visibleRename), "a visible selected row must stay in view and remain the active descendant after a same-ID rename")
    assert.match(visibleRename.name, /^Zulu Sample/)
    assert.ok(visibleRename.offset > beforeRename.offset + 5_500)
    assert.ok(beforeShrink.offset > shrunk.max, "the roster shrinks past the old viewport")
    assert.ok(chosenInView(shrunk), "a selected row that was in view must be revealed after the list clamps")
    assert.match(shrunk.name, /^Sample Rivera 450(?:,|$)/)
    assert.ok(shrunk.offset < shrunk.max)
  } finally { await me?.close(); await rig.stop() }
})
