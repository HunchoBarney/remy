import { expect, it } from "vitest"
import { photoFor } from "./shortlist-photos"

const webp = "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA="
const page = { url: "https://store.example/item?finish=blue", site: "store.example" }
const item = { name: "Desk lamp in blue", page, facts: [] }
const photo = { name: item.name, page: page.url, credit: "Example Studio", webp }

it("matches supplier photos by evidence rather than position, not model fields or a recognized maker", () => {
  const other = { ...photo, name: "Desk clock", credit: "Other" }
  expect(photoFor(item, [other, photo])).toEqual({ src: `data:image/webp;base64,${webp}`, credit: photo.credit })
  for (const [name, url] of [
    ["UGREEN Nexode 65W 3-Port Charger", "https://us.ugreen.com/products/65w-3-ports-gan-fast-charger"],
    ["soundcore Space One", "https://www.soundcore.com/products/space-one-a3035011"],
  ]) {
    const untrusted = { name, page: { url, site: new URL(url).hostname }, facts: [], photo: { ...photo, name, page: url }, image: "https://tracker.example/logo.jpg" }
    expect(photoFor(untrusted)).toBeUndefined()
  }
})

it("keeps ambiguous or conflicting variants compact", () => {
  const url = "https://store.example/item?finish=red"
  expect(photoFor(item, [photo, photo])).toBeUndefined()
  expect(photoFor(item, [{ ...photo, page: url }])).toBeUndefined()
  expect(photoFor(item, [{ ...photo, name: "Desk lamp in red" }])).toBeUndefined()
  expect(photoFor({ ...item, link: { kind: "product", url } }, [photo])).toBeUndefined()
  expect(photoFor({ ...item, price: { ...page, amount: 12, url } }, [photo])).toBeUndefined()
  expect(photoFor({ ...item, facts: [{ label: "Colour", text: "Red", url }] }, [photo])).toBeUndefined()
})

it("requires both dish and restaurant on a shared menu", () => {
  const dish = { name: "Soup", from: "Kitchen", page: { ...page, url: "https://kitchen.example/menu" }, facts: [] }
  const supplied = [{ ...photo, name: dish.name, from: dish.from, page: dish.page.url }]
  expect(photoFor(dish, supplied)?.credit).toBe(photo.credit)
  expect(photoFor({ ...dish, name: "Stew" }, supplied)).toBeUndefined()
  expect(photoFor({ ...dish, from: "Other kitchen" }, supplied)).toBeUndefined()
  expect(photoFor({ ...dish, from: undefined }, supplied)).toBeUndefined()
})

it("rejects remote, malformed, oversized and uncredited data", () => {
  for (const data of ["https://tracker.example/beacon", "data:image/webp;base64," + webp, "not base64", btoa("<svg></svg>"), webp + "a".repeat(131072)]) {
    expect(photoFor(item, [{ ...photo, webp: data }])).toBeUndefined()
  }
  expect(photoFor(item, [{ ...photo, credit: " " }])).toBeUndefined()
})
