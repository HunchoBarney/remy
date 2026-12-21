// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { useAwake, useShown } from "./use-awake"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => vi.restoreAllMocks())

const host = (key: unknown, visible: unknown) =>
  act(() => { window.dispatchEvent(new CustomEvent("remy:window", { detail: { key, visible } })) })

it("follows the Mac app's window state over the page's own focus and visibility", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  const seen: [boolean, boolean][] = []
  function Probe() {
    seen.push([useAwake(), useShown()])
    return null
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  act(() => root.render(<Probe />))
  expect(seen.at(-1)).toEqual([true, true])

  host(false, true)
  expect(seen.at(-1)).toEqual([false, true])
  expect(document.documentElement.hasAttribute("data-asleep")).toBe(true)

  host(false, false)
  expect(seen.at(-1)).toEqual([false, false])

  host(true, true)
  expect(seen.at(-1)).toEqual([true, true])
  expect(document.documentElement.hasAttribute("data-asleep")).toBe(false)

  host("yes", 1)
  expect(seen.at(-1)).toEqual([true, true])
  act(() => root.unmount())
})
