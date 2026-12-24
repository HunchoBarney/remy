// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { useMinute } from "./use-minute"

const sight = vi.hoisted(() => ({ shown: true }))
vi.mock("./use-awake", () => ({ useShown: () => sight.shown }))
afterEach(() => { vi.useRealTimers() })

it("keeps the time over a short absence, and is never more than half a minute behind", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ now: 1_000_000 })
  const root = createRoot(document.createElement("div"))
  let now = 0
  function Page() { now = useMinute(); return null }
  const look = (shown: boolean) => act(async () => { sight.shown = shown; root.render(<Page />) })
  const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
  await look(true)
  const opened = now
  await wait(5_000)
  await look(false)
  await wait(20_000)
  await look(true)
  expect(now).toBe(opened)
  await wait(5_000)
  expect(now).toBe(opened + 30_000)
  await look(false)
  await wait(45_000)
  await look(true)
  expect(now).toBe(opened + 75_000)
  await act(async () => root.unmount())
})
