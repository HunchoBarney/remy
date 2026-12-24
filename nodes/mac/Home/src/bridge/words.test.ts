// @vitest-environment happy-dom
import { SNAPSHOT_KEY } from "./snapshot"
import { afterEach, expect, it, vi } from "vitest"
import { forgetWords, Words, WORDS_KEY, WORDS_MAX_AGE_MS } from "./words"

afterEach(() => { vi.useRealTimers(); localStorage.clear() })
const opened = (key: string | null) => new Words(key)

it("is there again for the same home, at the same place", () => {
  const words = opened("home-a")
  words.set("reply:1", "Fine")
  words.set("reply:2", "No")
  expect(opened("home-a").all("reply:")).toEqual([["1", "Fine"], ["2", "No"]])
  expect(opened("home-a").get("chat")).toBeUndefined()
})

it("never shows one home's words to another, or to a page that isn't signed in", () => {
  opened("home-a").set("chat", "Private")
  expect(opened("home-b").all("")).toEqual([])
  expect(opened(null).all("")).toEqual([])
  opened("home-b").set("chat", "Mine")
  expect(localStorage.getItem(WORDS_KEY)).not.toContain("Private")
})

it("stays emptied, and is gone once dropped", () => {
  opened("home-a").set("note", "")
  expect(opened("home-a").get("note")).toBe("")
  const words = opened("home-a")
  words.set("note", undefined)
  expect(opened("home-a").all("")).toEqual([])
  expect(localStorage.getItem(WORDS_KEY)).toBeNull()
})

it("holds words on their way for the next page only", () => {
  const words = opened("home-a")
  words.set("chat", undefined, "On its way")
  expect(words.get("chat")).toBeUndefined()
  expect(opened("home-a").get("chat")).toBe("On its way")
  words.set("chat", undefined)
  expect(opened("home-a").get("chat")).toBeUndefined()
})

it("writes nothing down before he signs in, then keeps what he typed with what that home had", () => {
  opened("home-a").set("chat", "Before")
  opened("home-a").set("reply:1", "Older")
  const words = opened(null)
  words.set("reply:1", "Newer")
  expect(localStorage.getItem(WORDS_KEY)).not.toContain("Newer")
  words.keep("home-a")
  expect(words.get("chat")).toBe("Before")
  expect(opened("home-a").all("")).toEqual([["chat", "Before"], ["reply:1", "Newer"]])
})

it("drops one home's words when the key becomes another's", () => {
  const words = opened("home-a")
  words.set("chat", "Private")
  words.keep("home-b")
  expect(words.all("")).toEqual([])
  expect(opened("home-b").all("")).toEqual([])
})

it("forgets everything at sign-out, even what an old page still writes", () => {
  const old = opened("home-a")
  old.set("chat", "Private")
  expect(forgetWords(old).all("")).toEqual([])
  old.set("reply:1", "Still sending")
  expect(opened("home-a").all("")).toEqual([])
})

it("lets go of words he hasn't touched for months, and survives a damaged store", () => {
  vi.useFakeTimers().setSystemTime(1_000)
  opened("home-a").set("chat", "Old")
  vi.setSystemTime(1_001 + WORDS_MAX_AGE_MS)
  expect(opened("home-a").all("")).toEqual([])
  localStorage.setItem(WORDS_KEY, "{half")
  expect(opened("home-a").all("")).toEqual([])
})

it("skips values of no use, and makes room when this Mac's store is full", () => {
  localStorage.setItem(WORDS_KEY, JSON.stringify({ key: "home-a", places: { chat: { at: Date.now(), value: null }, bad: null, "reply:1": { at: Date.now(), value: "Fine" } } }))
  expect(opened("home-a").all("")).toEqual([["reply:1", "Fine"]])
  localStorage.setItem(SNAPSHOT_KEY, "big")
  const store = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (this.getItem(SNAPSHOT_KEY)) throw new Error("full")
    store.call(this, key, value)
  })
  opened("home-a").set("chat", "Kept")
  vi.restoreAllMocks()
  expect(opened("home-a").get("chat")).toBe("Kept")
})
