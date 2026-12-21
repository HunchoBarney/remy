// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyCharacter } from "@/components/remy-character"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it("turns a glance cut short by a state change back from where the eyes are, not from where they were going", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] })
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  vi.spyOn(Math, "random").mockReturnValue(0)
  const glances: Keyframe[][] = []
  vi.spyOn(Element.prototype, "animate").mockImplementation(function (this: Element, keyframes) {
    if (this.tagName.toLowerCase() === "g") glances.push(keyframes as Keyframe[])
    return {} as Animation
  })
  const host = document.body.appendChild(document.createElement("div"))
  let root: Root | undefined
  act(() => { root = createRoot(host); root.render(<RemyCharacter state="idle" />) })
  act(() => { vi.advanceTimersByTime(9000) })
  expect(glances.at(-1)?.[1].transform).toBe("translateX(-2.6px)")

  const midway = "matrix(1, 0, 0, 1, -1.3, 0)"
  const computed = window.getComputedStyle
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const style = computed(el, pseudo)
    return el.tagName.toLowerCase() === "g" ? ({ ...style, transform: midway } as CSSStyleDeclaration) : style
  })
  act(() => root!.render(<RemyCharacter state="thinking" />))
  expect(glances.at(-1)).toEqual([{ transform: midway }, { transform: "translateX(0px)" }])
  act(() => root!.unmount())
  host.remove()
})
