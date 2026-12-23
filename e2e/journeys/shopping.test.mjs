import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Choosing something to buy or eat in the new app. The pages are invented; the Brain, its checks and the app are real. */
let rig
const ANKER = "https://www.amazon.ca/Anker-Charger-Foldable/dp/B0C6DX66TN/ref=sr_1_3?keywords=usb+c+charger", UGREEN = "https://www.ugreen.example/products/nexode-65w", US = "https://www.amazon.com/dp/B09ZZZZZZZ"
const SAFFRON = "https://saffronhouse.example/menu", GARDEN = "https://gardenbowl.example/dinner", DASH = "https://www.doordash.com/store/saffron-house-1/"
const fact = (label, text, url) => ({ label, text, url, meets: true })
const chargers = { labels: ["Power", "Ports", "Cable"], options: [
  { name: "Anker 735 GaNPrime 65W", whole: true, from: "", url: ANKER, price: 39.99, currency: "CAD", price_url: ANKER, facts: [fact("USB-C", "Yes", ANKER), fact("Power", "65 W, enough for most 13–14\" laptops", ANKER), fact("Ports", "2 USB-C, 1 USB-A", ANKER)] },
  { name: "Ugreen Nexode 65W", whole: true, from: "", url: UGREEN, price: 29.99, currency: "USD", price_url: UGREEN, facts: [fact("USB-C", "Yes", UGREEN), fact("Power", "65 W", UGREEN), fact("Ports", "3 USB-C", UGREEN), fact("Cable", "Included", UGREEN)] },
  { name: "Only in the US store", whole: true, from: "", url: US, price: 19.99, currency: "CAD", price_url: US, facts: [] },
] }
const dinners = { labels: ["Protein", "Spice"], options: [
  { name: "One vegetable samosa", whole: false, from: "Saffron House", url: SAFFRON, price: 3.5, currency: "CAD", price_url: SAFFRON, facts: [fact("Vegetarian", "Vegetable samosa", SAFFRON)] },
  { name: "Chef's curry", whole: true, from: "Saffron House", url: SAFFRON, price: 16, currency: "CAD", price_url: SAFFRON, facts: [] },
  { name: "Paneer tikka bowl", whole: true, from: "Saffron House", url: SAFFRON, price: 18.5, currency: "CAD", price_url: SAFFRON, facts: [fact("Vegetarian", "Marked V on the menu", SAFFRON), fact("Protein", "Paneer, chickpeas", SAFFRON), fact("Spice", "Medium", SAFFRON)] },
  { name: "Crispy tofu rice bowl", whole: true, from: "Garden Bowl", url: GARDEN, price: 17, currency: "CAD", price_url: GARDEN, facts: [fact("Vegetarian", "Whole menu is vegetarian", GARDEN), fact("Protein", "Tofu, edamame", GARDEN)] },
  { name: "Dal", whole: true, from: "Saffron House", url: DASH, price: 14, currency: "CAD", price_url: DASH, facts: [] },
] }
const page = (url) => ({ url, title: new URL(url).hostname })
const amazon = { service: "amazon", want: "USB-C charger for a laptop", max_price: 40, must: ["USB-C"] }
const dinner = { service: "doordash", want: "Vegetarian dinner", place: "Kitsilano, Vancouver", country: "CA", max_price: 25, must: ["Vegetarian"], options: 2 }
const PRO = "https://www.amazon.ca/dp/B01NAWKYZ0", GRAY = "https://www.amazon.ca/dp/B01N6QKT7H"
const CHICKEN = "https://www.mcdonalds.com/us/en-us/product/mcchicken.html", FISH = "https://www.mcdonalds.com/us/en-us/product/filet-o-fish.html"
const webp = (file) => readFileSync(new URL(`../fixtures/shortlist/${file}.webp`, import.meta.url), "base64")
const photos = [
  { name: "Nintendo Joy-Con (L/R) Gray", page: GRAY, webp: webp("joy-con-gray"), credit: "Owen1962 · 2017" },
  { name: "Nintendo Switch Pro Controller", page: PRO, webp: webp("pro-controller"), credit: "Evan-Amos · 2017" },
  { name: "McChicken", from: "McDonald’s", page: CHICKEN, webp: webp("mcchicken"), credit: "Evan-Amos · 2011" },
  { name: "Filet-O-Fish", from: "McDonald’s", page: FISH, webp: webp("filet-o-fish"), credit: "Evan-Amos · 2011" },
]

function supplyPhotos(change) {
  const list = change.object?.shortlist
  if (!list) return change
  const supplied = photos.filter(({ page }) => list.options.some((option) => option.page.url === page))
  return supplied.length ? { ...change, object: { ...change.object, shortlist_photos: supplied } } : change
}

function compared(entries, from = "") {
  const options = entries.map(([name, url, price, label, text]) => ({
    name, url, whole: true, price, price_url: url, currency: from ? "USD" : "CAD", from, facts: [fact(label, text, url)],
  }))
  return { text: JSON.stringify({ labels: [entries[0][3]], options }), sources: options.map(({ url }) => page(url)) }
}

function shopper(body) {
  const items = Array.isArray(body.input) ? body.input : []
  const text = (item) => typeof item.content === "string" ? item.content : (item.content ?? []).map((part) => part.text ?? "").join("\n")
  const from = items.findLastIndex((item) => item.role === "user")
  const said = text(items[from] ?? {}), after = items.slice(from + 1)
  if (body.text?.format?.name === "shortlist") {
    if (/controllers/i.test(said)) return compared([
      ["Nintendo Switch Pro Controller", PRO, 84.99, "Layout", "One controller"],
      [/wrong color/i.test(said) ? "Neon Joy-Con" : "Nintendo Joy-Con (L/R) Gray", GRAY, 89.99, "Layout", "Left and right"],
    ])
    if (/sandwiches/i.test(said)) return compared([["McChicken", CHICKEN, 4.49, "Protein", "Chicken"], ["Filet-O-Fish", FISH, 5.49, "Protein", "Fish"]], "McDonald’s")
    if (/unicorn/i.test(said)) return { text: JSON.stringify({ labels: [], options: [{ ...chargers.options[0], name: "Unicorn-horn charger" }] }), sources: [page(UGREEN)] }
    return /dinner/i.test(said) ? { text: JSON.stringify(dinners), sources: [SAFFRON, GARDEN, DASH].map(page) } : { text: JSON.stringify(chargers), sources: [ANKER, UGREEN, US].map(page) }
  }
  if (!body.tools?.some(({ name }) => name === "shortlist")) return
  if (/controllers/i.test(said)) return after.length ? "The Joy-Con split into two." : { tool: "shortlist", args: { service: "amazon", want: /wrong color/i.test(said) ? "Controllers, wrong color" : "Switch controllers", store: "amazon.ca" } }
  if (/sandwiches/i.test(said)) return after.length ? "The McChicken costs less." : { tool: "shortlist", args: { service: "doordash", want: "Sandwiches", place: "Seattle", country: "US" } }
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

before(async () => {
  rig = await startRig({ next: true, keysVars: { RESPONSES_PER_MINUTE: "60" } })
  rig.model.override = shopper
  const send = rig.mac.send.bind(rig.mac)
  rig.mac.send = (message) => send(message.changes ? { ...message, changes: message.changes.map(supplyPhotos) } : message)
})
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
  assert.equal(await shown.getByRole("img").count(), 0)
  assert.equal(await anker.getByText("Not found", { exact: true }).isVisible(), false)
  await shown.getByRole("button", { name: "Details" }).click()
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
  await shown.getByRole("button", { name: "Details" }).click()
  await shown.getByText("Whole menu is vegetarian").waitFor()
  assert.deepEqual(await shown.getByRole("listitem").count(), 2)
  // A side and a dish no menu calls vegetarian came first in the answer, and neither takes a place.
  assert.doesNotMatch(await shown.innerText(), /samosa|curry/)
  assert.deepEqual((await hrefs(shown)).filter((href) => /doordash/.test(href)), ["https://www.doordash.com/"])
  await shown.getByRole("button", { name: "Copy order: Crispy tofu rice bowl" }).click()
  assert.equal(await me.page.evaluate(() => navigator.clipboard.readText()), "Crispy tofu rice bowl\nGarden Bowl")
  await me.shot("dinner")
  assert.equal((await me.ask("Give me the exact order for the second one")).text, "Crispy tofu rice bowl\nGarden Bowl")
})

journey("an exact local controller photo opens in place and details are optional", async (me, card) => {
  await me.ask("Compare two Switch controllers on Amazon.ca")
  const shown = card("Switch controllers")
  await shown.getByRole("img", { name: "Nintendo Switch Pro Controller" }).waitFor()
  assert.deepEqual(await shown.getByRole("img").evaluateAll((photos) => Promise.all(photos.map(async (img) => {
    await img.decode()
    return img.currentSrc.startsWith("data:image/webp;base64,") && img.naturalWidth > 400
  }))), [true, true])
  await me.shot("controllers")
  const src = await shown.getByRole("img").first().getAttribute("src")
  await shown.getByRole("button", { name: /Enlarge Nintendo Switch/ }).click()
  const detail = me.page.getByRole("dialog", { name: "Nintendo Switch Pro Controller" })
  await detail.getByRole("img").waitFor()
  await detail.getByText("Photo: Evan-Amos · 2017").waitFor()
  assert.equal(await detail.getByRole("img").getAttribute("src"), src)
  await me.page.keyboard.press("Escape")
  await detail.waitFor({ state: "hidden" })
  const details = shown.getByRole("button", { name: "Details" })
  await details.click()
  await shown.getByText("Left and right", { exact: true }).waitFor()
  await details.click()
  assert.equal(await shown.getByText("Left and right", { exact: true }).isVisible(), false)
})

journey("a different finish cannot borrow the pictured variant, and a broken photo leaves both links usable", async (me, card) => {
  await me.ask("Find controllers on Amazon.ca, even the wrong color")
  const shown = card("Controllers, wrong color")
  await shown.getByRole("img", { name: "Nintendo Switch Pro Controller" }).waitFor()
  assert.equal(await shown.getByRole("img").count(), 1)
  await me.shot("mixed")
  await shown.getByRole("img").dispatchEvent("error")
  await shown.getByRole("img").waitFor({ state: "detached" })
  assert.equal(await shown.getByRole("link", { name: /Open on Amazon/ }).count(), 2)
})

journey("the restaurant’s exact dishes are pictured alongside menu prices and the DoorDash handoff", async (me, card) => {
  await me.ask("Compare McDonald’s sandwiches in Seattle for DoorDash")
  const shown = card("Sandwiches")
  await shown.getByRole("img", { name: "Filet-O-Fish" }).waitFor()
  await shown.getByText("$4.49").waitFor()
  await shown.getByRole("button", { name: "Copy order: McChicken" }).waitFor()
  await shown.getByRole("link", { name: /Open DoorDash/ }).waitFor()
  assert.deepEqual(await shown.getByRole("img").evaluateAll((images) => images.map((img) => img.alt)), ["McChicken", "Filet-O-Fish"])
  assert.ok(await shown.getByRole("img").evaluateAll((images) => images.every((img) => img.src.startsWith("data:image/webp;base64,"))))
  await me.shot("sandwiches")
}, { dark: true })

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
