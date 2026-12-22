import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Choosing something to buy or eat in the new app. The pages are invented; the Brain, its checks and the app are real. */
let rig
const ANKER = "https://www.amazon.ca/Anker-Charger-Foldable/dp/B0C6DX66TN/ref=sr_1_3?keywords=usb+c+charger", UGREEN = "https://www.ugreen.example/products/nexode-65w", US = "https://www.amazon.com/dp/B09ZZZZZZZ"
const SAFFRON = "https://saffronhouse.example/menu", GARDEN = "https://gardenbowl.example/dinner", DASH = "https://www.doordash.com/store/saffron-house-1/"
const fact = (label, text, url) => ({ label, text, url })
const chargers = { labels: ["Power", "Ports", "Cable"], options: [
  { name: "Anker 735 GaNPrime 65W", from: "", url: ANKER, price: 39.99, currency: "CAD", price_url: ANKER, facts: [fact("USB-C", "Yes", ANKER), fact("Power", "65 W, enough for most 13–14\" laptops", ANKER), fact("Ports", "2 USB-C, 1 USB-A", ANKER)] },
  { name: "Ugreen Nexode 65W", from: "", url: UGREEN, price: 29.99, currency: "USD", price_url: UGREEN, facts: [fact("USB-C", "Yes", UGREEN), fact("Power", "65 W", UGREEN), fact("Ports", "3 USB-C", UGREEN), fact("Cable", "Included", UGREEN)] },
  { name: "Only in the US store", from: "", url: US, price: 19.99, currency: "CAD", price_url: US, facts: [] },
] }
const dinners = { labels: ["Protein", "Spice"], options: [
  { name: "Paneer tikka bowl", from: "Saffron House", url: SAFFRON, price: 18.5, currency: "CAD", price_url: SAFFRON, facts: [fact("Vegetarian", "Marked V on the menu", SAFFRON), fact("Protein", "Paneer, chickpeas", SAFFRON), fact("Spice", "Medium", SAFFRON)] },
  { name: "Crispy tofu rice bowl", from: "Garden Bowl", url: GARDEN, price: 17, currency: "CAD", price_url: GARDEN, facts: [fact("Vegetarian", "Whole menu is vegetarian", GARDEN), fact("Protein", "Tofu, edamame", GARDEN)] },
  { name: "Dal", from: "Saffron House", url: DASH, price: 14, currency: "CAD", price_url: DASH, facts: [] },
] }
const page = (url) => ({ url, title: new URL(url).hostname })
const amazon = { service: "amazon", want: "USB-C charger for a laptop", max_price: 40, must: ["USB-C"] }
const dinner = { service: "doordash", want: "Vegetarian dinner", place: "Kitsilano, Vancouver", country: "CA", max_price: 25, must: ["Vegetarian"], options: 2 }

function shopper(body) {
  const items = Array.isArray(body.input) ? body.input : []
  const text = (item) => typeof item.content === "string" ? item.content : (item.content ?? []).map((part) => part.text ?? "").join("\n")
  const from = items.findLastIndex((item) => item.role === "user")
  const said = text(items[from] ?? {}), after = items.slice(from + 1)
  if (body.text?.format?.name === "shortlist") {
    if (/unicorn/i.test(said)) return { text: JSON.stringify({ labels: [], options: [{ ...chargers.options[0], name: "Unicorn-horn charger" }] }), sources: [page(UGREEN)] }
    return /dinner/i.test(said) ? { text: JSON.stringify(dinners), sources: [SAFFRON, GARDEN, DASH].map(page) } : { text: JSON.stringify(chargers), sources: [ANKER, UGREEN, US].map(page) }
  }
  if (!body.tools?.some(({ name }) => name === "shortlist")) return
  if (/unicorn/i.test(said)) return after.length ? "I found nothing I can stand behind. Any USB-C charger would widen it." : { tool: "shortlist", args: { ...amazon, want: "unicorn-horn charger", store: "amazon.ca" } }
  if (/Amazon\.ca/.test(said)) return after.length ? "I'd take the Anker: it's 65 W and in budget. Its page doesn't say whether a cable comes with it." : { tool: "shortlist", args: { ...amazon, store: "amazon.ca" } }
  if (/on Amazon/.test(said)) {
    const so = JSON.stringify(after), store = /He answered[\s\S]*?(amazon\.[a-z.]+)/.exec(so)?.[1]
    if (/He sees this on the card/.test(so)) return "The Anker fits."
    if (store) return { tool: "shortlist", args: { ...amazon, store } }
    return !after.length ? { tool: "shortlist", args: amazon } : /He has been asked/.test(so) ? "Which one?" : { tool: "ask_him", args: { questions: [{ text: "Which Amazon store do you use?", options: ["amazon.ca", "amazon.com"] }] } }
  }
  if (/DoorDash/.test(said)) return after.length ? "The paneer bowl is spicier, and the tofu bowl costs less. Prices are the restaurants' own." : { tool: "shortlist", args: dinner }
  if (/exact order/.test(said)) return JSON.stringify(items).includes("Crispy tofu rice bowl") ? "Crispy tofu rice bowl\nGarden Bowl" : "I don't know what was on the card."
}

before(async () => { rig = await startRig({ next: true }); rig.model.override = shopper })
after(async () => { await rig?.stop() })
const hrefs = (part) => part.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")))
const journey = (name, go, options) => test(name, async () => {
  const me = await person(rig, options)
  try {
    await me.page.getByRole("main").getByRole("textbox").first().waitFor()
    await go(me, (title) => me.page.getByRole("article", { name: title }))
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

journey("a charger to buy: compared by what their pages say, and opened in the Amazon store he named", async (me, card) => {
  assert.match((await me.ask("Find a USB-C charger under $40 on Amazon.ca for my laptop")).text, /I'd take the Anker/)
  const shown = card("USB-C charger for a laptop")
  await shown.getByText("CA$39.99").waitFor()
  assert.deepEqual(await shown.getByRole("listitem").count(), 2)
  const [anker, ugreen] = [shown.getByRole("listitem").nth(0), shown.getByRole("listitem").nth(1)]
  await anker.getByText("Not found", { exact: true }).waitFor()
  await ugreen.getByText("Price not found").waitFor()
  assert.equal(await anker.getByRole("link", { name: "Open on Amazon: Anker 735 GaNPrime 65W" }).getAttribute("href"), "https://www.amazon.ca/dp/B0C6DX66TN")
  assert.equal(await ugreen.getByRole("link", { name: "Search Amazon: Ugreen Nexode 65W" }).getAttribute("href"), "https://www.amazon.ca/s?k=Ugreen+Nexode+65W")
  assert.ok(!(await shown.innerText()).includes("Only in the US store"))
  await me.shot("charger")
})

journey("dinner near him: two meals from the restaurants' menus, the exact order when he asks, and DoorDash's own page", async (me, card) => {
  await me.context.grantPermissions(["clipboard-read", "clipboard-write"])
  await me.ask("Find two vegetarian dinner options near Kitsilano, Vancouver for under $25 and I'll use DoorDash")
  const shown = card("Vegetarian dinner")
  await shown.getByText("Whole menu is vegetarian").waitFor()
  assert.deepEqual(await shown.getByRole("listitem").count(), 2)
  assert.deepEqual((await hrefs(shown)).filter((href) => /doordash/.test(href)), ["https://www.doordash.com/"])
  await shown.getByRole("button", { name: "Copy order: Crispy tofu rice bowl" }).click()
  assert.equal(await me.page.evaluate(() => navigator.clipboard.readText()), "Crispy tofu rice bowl\nGarden Bowl")
  await me.shot("dinner")
  assert.equal((await me.ask("Give me the exact order for the second one")).text, "Crispy tofu rice bowl\nGarden Bowl")
})

journey("with no store named he is asked which one, and his answer decides the link", async (me, card) => {
  const box = me.page.getByRole("main").getByRole("textbox").first()
  await box.fill("Find me a USB-C charger on Amazon")
  // Enter does nothing until the app has heard who Remy is, and the words stay in the box.
  for (let tries = 0; await box.inputValue() && tries < 20; tries++) { await box.press("Enter"); await me.page.waitForTimeout(500) }
  await me.page.getByRole("button", { name: "amazon.ca", exact: true }).first().click({ timeout: 20_000 })
  const shown = card("USB-C charger for a laptop")
  await shown.getByRole("link", { name: /^Open on Amazon/ }).waitFor({ timeout: 20_000 })
  assert.ok((await hrefs(shown)).includes("https://www.amazon.ca/dp/B0C6DX66TN"))
})

journey("when no page backs a find there is no card, only Remy saying so", async (me, card) => {
  assert.match((await me.ask("Find me a unicorn-horn charger on Amazon.ca")).text, /found nothing I can stand behind/)
  assert.equal(await card("unicorn-horn charger").count(), 0)
})

test("nothing was ever asked of Amazon or DoorDash, and no app was used", () => {
  assert.deepEqual(rig.opened, [])
  assert.deepEqual(rig.services.calls, [])
})
