import { expect, it } from "vitest"
import { share } from "./share"

const made = () => ({ threads: [{ id: "a", at: 1, diff: { files: 2 } }, { id: "b", at: 2, diff: { files: 3 } }], names: ["x"], offline: false })

it("hands back the same thing when nothing changed", () => {
  const was = made()
  expect(share(was, made())).toBe(was)
})

it("keeps every row but the one that changed, also when the list is in another order", () => {
  const was = made(), now = made()
  now.threads = [{ ...now.threads[1], at: 9 }, now.threads[0]]
  const next = share(was, now)
  expect(next).toEqual(now)
  expect(next.threads[1]).toBe(was.threads[0])
  expect(next.threads[0]).not.toBe(was.threads[1])
  expect(next.threads[0].diff).toBe(was.threads[1].diff)
  expect(next.names).toBe(was.names)
})

it("sees a field or a row that went, came, or is there without a value", () => {
  expect(share({ a: 1, b: 2 }, { a: 1 })).toEqual({ a: 1 })
  expect(Object.keys(share<object>({ a: 1 }, { a: 1, b: undefined }))).toEqual(["a", "b"])
  expect(share([1, 2], [1])).toEqual([1])
  expect(share<unknown>([{ id: "a" }], { id: "a" })).toEqual({ id: "a" })
})
