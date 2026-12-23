import { expect, it } from "vitest"
import type { Shortlist } from "@/work/model"
import { photoFor } from "./shortlist-photos"

const amazon: Shortlist = { service: "amazon", store: "amazon.ca", currency: "CAD", checked_at: 0, options: [] }
const restaurant: Shortlist = { service: "doordash", place: "Seattle", currency: "USD", checked_at: 0, options: [] }
const url = "https://www.amazon.ca/dp/B01NAWKYZ0"
const pro = { name: "Nintendo Switch Pro Controller", page: { url, site: "amazon.ca" }, link: { kind: "product" as const, url }, facts: [] }
const fish = { name: "Filet-O-Fish®", from: "McDonald’s", page: { url: "https://www.mcdonalds.com/us/en-us/product/filet-o-fish.html", site: "mcdonalds.com" }, facts: [] }

it("uses a bundled image only when the source and variant agree, regardless of image fields from the wire", () => {
  const untrusted = { ...pro, photo: "https://tracker.example/beacon" }
  expect(photoFor(amazon, untrusted)?.src).toMatch(/pro-controller\.webp$/)
  expect(photoFor(amazon, { ...pro, name: "Nintendo Switch Pro Controller – Black" })?.src).toMatch(/pro-controller\.webp$/)
  const gray = "https://www.amazon.ca/dp/B01N6QKT7H"
  for (const name of ["Nintendo Joy-Con, Grey - Wii Left and Right Edition", "Nintendo Joy-Con (L/R) - Gray"]) {
    expect(photoFor(amazon, { name, page: { ...pro.page, url: gray }, facts: [] })?.src).toMatch(/joy-con-gray\.webp$/)
  }
  for (const other of ["https://www.amazon.ca/dp/B01N6QKT7H", `${url}?variant=red`, "https://www.amazon.ca.example/dp/B01NAWKYZ0"]) {
    expect(photoFor(amazon, { ...untrusted, page: { ...pro.page, url: other } })).toBeUndefined()
    expect(photoFor(amazon, { ...untrusted, link: { ...pro.link, url: other } })).toBeUndefined()
    expect(photoFor(amazon, { ...untrusted, facts: [{ label: "Finish", text: "Red", url: other }] })).toBeUndefined()
    expect(photoFor(amazon, { ...untrusted, price: { ...pro.page, url: other, amount: 55 } })).toBeUndefined()
  }
  expect(photoFor(amazon, { ...pro, name: "Nintendo Switch Pro Controller Zelda" })).toBeUndefined()
})

it("requires the exact menu item, restaurant and market, not a menu, another sandwich or a similar restaurant", () => {
  expect(photoFor(restaurant, fish)?.src).toMatch(/filet-o-fish\.webp$/)
  expect(photoFor(restaurant, { ...fish, name: "Filet-O-Fish® Sandwich" })?.src).toMatch(/filet-o-fish\.webp$/)
  expect(photoFor(restaurant, { ...fish, name: "Double Filet-O-Fish" })).toBeUndefined()
  expect(photoFor(restaurant, { ...fish, from: "McDonald’s Cafe" })).toBeUndefined()
  expect(photoFor({ ...restaurant, currency: "CAD" }, fish)).toBeUndefined()
  expect(photoFor(restaurant, { ...fish, page: { ...fish.page, url: "https://www.mcdonalds.com/us/en-us/menu.html" } })).toBeUndefined()
  expect(photoFor(restaurant, { ...fish, name: "Quarter Pounder® with Cheese", page: { ...fish.page, url: "https://www.mcdonalds.com/us/en-us/product/quarter-pounder-with-cheese.html" } })?.src).toMatch(/quarter-pounder-cheese\.webp$/)
})
