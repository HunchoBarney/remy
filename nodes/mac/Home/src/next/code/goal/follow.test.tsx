// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import { Follow } from "./bits"

async function talk() {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const size = { lines: 800, box: 500 }
  const show = (stamp: number) => act(async () => root.render(<Follow label="Conversation" stamp={stamp}>lines</Follow>))
  await show(0)
  const box = host.querySelector<HTMLElement>("[role=log]")!
  Object.defineProperties(box, { scrollHeight: { get: () => Math.max(size.lines, size.box) }, clientHeight: { get: () => size.box } })
  const scroll = (top: number) => act(async () => { box.scrollTop = top; box.dispatchEvent(new Event("scroll")) })
  return { host, box, size, show, scroll, end: async () => { await act(async () => root.unmount()); host.remove() } }
}

it("follows again once the window is tall enough to show all of a talk he scrolled up in", async () => {
  const { host, box, size, show, scroll, end } = await talk()
  await scroll(100)
  size.box = 900
  await scroll(0)
  size.lines = 1000
  await show(1)
  expect(host.textContent).not.toContain("Latest")
  expect(box.scrollTop).toBe(1000)
  await end()
})

it("stays where he was reading while another area hides it", async () => {
  const { host, box, size, show, scroll, end } = await talk()
  await scroll(100)
  const { lines, box: height } = size
  size.lines = size.box = 0
  await act(async () => { box.dispatchEvent(new Event("scroll")) })
  Object.assign(size, { lines: lines + 200, box: height })
  await show(1)
  expect(box.scrollTop).toBe(100)
  expect(host.textContent).toContain("Latest")
  await end()
})
