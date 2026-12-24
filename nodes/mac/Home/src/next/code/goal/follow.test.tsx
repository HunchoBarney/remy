// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import { Follow } from "./bits"

it("puts him back where he was reading when the lines come back after another area", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const show = (lines: number) => act(async () => root.render(<Follow label="Conversation" stamp={lines}>{lines ? "lines" : null}</Follow>))
  await show(0)
  const box = host.querySelector<HTMLElement>("[role=log]")!
  let height = 0
  Object.defineProperties(box, { scrollHeight: { get: () => Math.max(height, 500) }, clientHeight: { get: () => 500 } })
  const scroll = (top: number) => act(async () => { box.scrollTop = top; box.dispatchEvent(new Event("scroll")) })
  height = 4000
  await show(9)
  expect(box.scrollTop).toBe(4000)
  await scroll(1200)
  height = 0
  await scroll(0)
  await show(0)
  height = 4000
  await show(9)
  expect(box.scrollTop).toBe(1200)
  await act(async () => root.unmount())
  host.remove()
})
