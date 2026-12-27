// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { toast } from "sonner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { takenBack } from "@/next/undo"
import { Toaster } from "./sonner"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root, page: HTMLElement
beforeEach(() => {
  vi.useFakeTimers()
  page = document.body.appendChild(document.createElement("main"))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  act(() => root.render(<Toaster />))
})
afterEach(async () => { toast.dismiss(); await wait(1000); act(() => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers() })

const wait = async (ms: number) => { for (let n = 0; n < ms; n += 50) await act(() => vi.advanceTimersByTimeAsync(50)) }
const up = () => [...document.querySelectorAll("[data-sonner-toast]")].map((n) => n.querySelector("[data-title]")!.textContent)
const notice = (words: string) => [...document.querySelectorAll("[data-sonner-toast]")].find((n) => n.textContent!.includes(words))!
const list = () => document.querySelector("[data-sonner-toaster]")!
const fire = (on: Element, type: string, more: MouseEventInit = {}) => act(async () => { on.dispatchEvent(new MouseEvent(type, { bubbles: true, ...more })) })

it("lets the others go when the notice under the pointer goes first", async () => {
  toast("One"); toast("Two"); const removing = toast("Removing", { duration: Infinity })
  await wait(100)
  await fire(notice("Removing"), "mouseover", { relatedTarget: page })
  toast.dismiss(removing)
  await wait(500)
  await fire(page, "mouseover", { relatedTarget: list() })
  await wait(4500)
  expect(up()).toEqual([])
})

it("still holds them while the pointer is on one", async () => {
  toast("One"); toast("Two")
  await wait(100)
  await fire(notice("Two"), "mouseover", { relatedTarget: page })
  await wait(10_000)
  expect(up()).toEqual(["Two", "One"])
})

it("lets a notice go after a press that ended off it", async () => {
  toast("One")
  await wait(100)
  await fire(list(), "pointerdown")
  await wait(10_000)
  expect(up()).toEqual(["One"])
  await fire(page, "pointerup")
  await wait(4500)
  expect(up()).toEqual([])
})

it("lets later notices go after one went while pressed", async () => {
  const removing = toast("Removing", { duration: Infinity })
  await wait(100)
  await fire(list(), "pointerdown")
  toast.dismiss(removing)
  await wait(500)
  expect(up()).toEqual([])
  toast("Later")
  await wait(4800)
  expect(up()).toEqual([])
})

it("never ends a drag elsewhere in the window", async () => {
  const ended = vi.fn()
  document.addEventListener("pointerup", ended)
  await fire(page, "pointerdown", { buttons: 1 })
  toast("One"); toast("Two")
  await wait(100)
  await fire(page, "mouseover", { buttons: 1 })
  document.removeEventListener("pointerup", ended)
  expect(ended).not.toHaveBeenCalled()
})

it("lets later notices go when he clicked elsewhere in between", async () => {
  const removing = toast("Removing", { duration: Infinity })
  await wait(100)
  await fire(list(), "pointerdown")
  toast.dismiss(removing)
  await wait(500)
  await fire(page, "pointerdown")
  await fire(page, "pointerup")
  toast("Later")
  await wait(4800)
  expect(up()).toEqual([])
})

it("tells only Sonner, so nothing else takes it for the end of a press", async () => {
  const heard = vi.fn()
  for (const type of ["pointerup", "dragend"]) document.addEventListener(type, heard)
  toast("One"); toast("Two")
  await wait(100)
  await fire(page, "mouseover")
  for (const type of ["pointerup", "dragend"]) document.removeEventListener(type, heard)
  expect(heard).not.toHaveBeenCalled()
})

it("does not bring back a superseded move notice when dismiss frames run before publication", async () => {
  const frames: FrameRequestCallback[] = []
  const frame = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((draw) => frames.push(draw))
  const draw = () => act(() => { for (const run of frames.splice(0)) run(performance.now()) })
  try {
    const superseded = new AbortController()
    const old = takenBack(Promise.resolve("Moved to 2 PM"), superseded.signal)
    await Promise.resolve()
    superseded.abort()
    expect(await old).toBe(false)
    draw()
    draw()

    const current = takenBack(Promise.resolve("Moved to 3 PM"))
    await Promise.resolve()
    await act(() => vi.advanceTimersByTimeAsync(0))
    draw()
    draw()
    const active = [...document.querySelectorAll("[data-sonner-toast]:not([data-removed=true])")]
    expect(active.map((node) => node.querySelector("[data-title]")?.textContent)).toEqual(["Moved to 3 PM"])
    act(() => notice("Moved to 3 PM").querySelector<HTMLButtonElement>("button[data-action]")!.click())
    expect(await current).toBe(true)
  } finally {
    frame.mockRestore()
  }
})
