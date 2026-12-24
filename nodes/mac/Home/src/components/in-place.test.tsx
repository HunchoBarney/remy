// @vitest-environment happy-dom
import { Activity, act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { AnimatePresence } from "./in-place"
import { MovingRow } from "./moving-row"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
afterEach(() => { document.body.innerHTML = "" })

it("shows a page again with its rows in place, and still moves one that comes later", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  const show = (visible: boolean, rows: string[]) => act(async () => root.render(
    <Activity mode={visible ? "visible" : "hidden"}><AnimatePresence initial={false}>{rows.map((r) => <MovingRow key={r} id={r} />)}</AnimatePresence></Activity>,
  ))
  /** How often the row was seen part way, until it has settled in view. */
  const partWay = async (id: string) => {
    let seen = 0
    for (let settled = 0; settled < 10;) {
      await act(async () => { await new Promise((done) => setTimeout(done, 5)) })
      const opacity = Number(document.getElementById(id)!.style.opacity)
      if (opacity > 0 && opacity < 1) seen++
      settled = opacity === 1 ? settled + 1 : 0
    }
    return seen
  }
  await show(true, ["a"])
  await partWay("a")
  await show(true, ["a", "b"])
  expect(await partWay("b")).toBeGreaterThan(0)
  await show(false, ["a", "b"])
  await show(true, ["a", "b"])
  expect(document.getElementById("b")!.style.opacity).toBe("1")
  expect(await partWay("b")).toBe(0)
  await show(true, ["a", "b", "c"])
  expect(await partWay("c")).toBeGreaterThan(0)
  await act(async () => { await new Promise((done) => setTimeout(done, 400)) })
  expect(document.getElementById("c")!.style.overflow).toBe("visible")
  await act(async () => root.unmount())
})
