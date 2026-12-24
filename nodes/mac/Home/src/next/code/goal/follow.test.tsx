// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Follow } from "./bits"

let resized = () => {}
vi.stubGlobal("ResizeObserver", class { constructor(then: () => void) { resized = then } observe() {} disconnect() {} })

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
  const resize = (height: number) => act(async () => { size.box = height; resized() })
  await resize(size.box)
  return { host, box, size, show, scroll, resize, end: async () => { await act(async () => root.unmount()); host.remove() } }
}

it("follows again once the window is tall enough to show all of a talk he scrolled up in", async () => {
  const { host, box, size, show, scroll, resize, end } = await talk()
  await scroll(0)
  await show(1)
  expect(host.textContent).toContain("Latest")
  await resize(900)
  expect(host.textContent).not.toContain("Latest")
  size.lines = 1000
  await show(2)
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

it("keeps the newest line in sight when the offline notice makes it shorter, but not if he scrolled up", async () => {
  const { box, scroll, resize, end } = await talk()
  await scroll(300)
  await resize(450)
  expect(box.scrollTop).toBe(800)
  await scroll(100)
  await resize(400)
  expect(box.scrollTop).toBe(100)
  await end()
})

it("stays at the step he opened when a second line in the box makes it shorter", async () => {
  const { box, size, scroll, resize, end } = await talk()
  await scroll(300)
  size.lines = 1400
  await resize(480)
  expect(box.scrollTop).toBe(300)
  await end()
})
