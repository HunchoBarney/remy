// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { guardClickThrough, REPEAT_PRESS_MS } from "./click-through"

let remove: () => void
let a: HTMLButtonElement
let b: HTMLButtonElement
const seen: string[] = []
const record = (event: Event) => seen.push(`${event.type}:${(event.currentTarget as Element).id}`)

beforeEach(() => {
  document.body.innerHTML = '<button id="a"><span>A</span></button><button id="b">B</button>'
  a = document.querySelector("#a")!
  b = document.querySelector("#b")!
  for (const el of [a, b]) for (const type of ["pointerdown", "pointerup", "mousedown", "click", "dblclick"]) el.addEventListener(type, record)
  seen.length = 0
  remove = guardClickThrough(document)
})
afterEach(() => {
  remove()
  vi.useRealTimers()
})

const click = (target: Element, detail: number) => target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }))
const pointer = (target: Element, type: "pointerdown" | "pointerup", x = 10) =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, button: 0, clientX: x, clientY: 10 }))

it("lets a double-click on one control through, including a click on its child", () => {
  click(a, 1)
  click(a.firstElementChild!, 2)
  a.firstElementChild!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }))
  expect(seen).toEqual(["click:a", "click:a", "dblclick:a"])
})

it("stops the second click and the dblclick when they land on another control, and never a keyboard click", () => {
  click(a, 1)
  expect(click(b, 2)).toBe(false)
  b.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 }))
  click(b, 3)
  click(b, 0)
  click(b, 1)
  expect(seen).toEqual(["click:a", "click:b", "click:b"])
})

it("stops a repeated click once its first control left the page", () => {
  click(a, 1)
  a.remove()
  click(b, 2)
  expect(seen).toEqual(["click:a"])
})

it("holds a whole repeated press on something new at the same spot, so press-to-open controls stay shut", () => {
  pointer(a, "pointerdown"); pointer(a, "pointerup"); click(a, 1)
  pointer(b, "pointerdown"); pointer(b, "pointerup"); click(b, 1)
  expect(seen).toEqual(["pointerdown:a", "pointerup:a", "click:a"])
})

it("treats a later or distant press as a new one", () => {
  vi.useFakeTimers()
  pointer(a, "pointerdown"); pointer(a, "pointerup"); click(a, 1)
  pointer(b, "pointerdown", 40); pointer(b, "pointerup", 40); click(b, 1)
  vi.advanceTimersByTime(REPEAT_PRESS_MS + 1)
  pointer(a, "pointerdown", 40); pointer(a, "pointerup", 40); click(a, 1)
  expect(seen).toEqual(["pointerdown:a", "pointerup:a", "click:a", "pointerdown:b", "pointerup:b", "click:b", "pointerdown:a", "pointerup:a", "click:a"])
})

it("installs once per document and stops guarding when the last caller leaves", () => {
  const again = guardClickThrough(document)
  again()
  again()
  click(a, 1)
  click(b, 2)
  expect(seen).toEqual(["click:a"])
  remove()
  remove = () => {}
  click(a, 1)
  click(b, 2)
  expect(seen).toEqual(["click:a", "click:a", "click:b"])
})
