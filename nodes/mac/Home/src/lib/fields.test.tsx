// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import { useFields } from "./fields"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface State { typed: string; feed: string[]; paused: boolean }

function mount(use: (state: State) => string) {
  let state: State = { typed: "", feed: ["a"], paused: false }
  const listeners = new Set<() => void>()
  const seen = { redraws: 0, last: undefined as unknown as State }
  function Screen() {
    seen.redraws++
    seen.last = useFields((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => state)
    return use(seen.last)
  }
  const el = document.createElement("div")
  const root = createRoot(el)
  act(() => root.render(<Screen />))
  const set = (patch: Partial<State>) => act(() => { state = { ...state, ...patch }; listeners.forEach((l) => l()) })
  return { el, seen, set, again: () => act(() => root.render(<Screen />)), end: () => act(() => root.unmount()) }
}

it("redraws for a field it reads, and not for one it doesn't", () => {
  const { el, seen, set, end } = mount(({ feed }) => feed.join())
  const first = seen.last
  set({ typed: "h" })
  set({ typed: "he" })
  expect(seen.redraws).toBe(1)
  set({ feed: ["a", "b"] })
  expect(el.textContent).toBe("a,b")
  expect(seen.redraws).toBe(2)
  expect(seen.last).not.toBe(first)
  end()
})

it("never reads an old value of a field it hadn't read before, in a press or a later draw", () => {
  let wants = false
  const { el, seen, set, again, end } = mount((state) => (wants ? state.typed : String(state.paused)))
  set({ typed: "hello" })
  expect(seen.last.typed).toBe("hello")
  wants = true
  again()
  expect(el.textContent).toBe("hello")
  set({ typed: "hello there" })
  expect(el.textContent).toBe("hello there")
  end()
})

it("counts a copy of the state as reading all of it", () => {
  const { el, set, end } = mount((state) => JSON.stringify({ ...state }))
  set({ typed: "x" })
  expect(JSON.parse(el.textContent!)).toEqual({ typed: "x", feed: ["a"], paused: false })
  set({ paused: true })
  expect(JSON.parse(el.textContent!).paused).toBe(true)
  end()
})
