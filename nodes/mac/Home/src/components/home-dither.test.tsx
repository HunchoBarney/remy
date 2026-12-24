// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { HomeDither } from "./home-dither"

const env = vi.hoisted(() => ({ reduce: false }))
vi.mock("motion/react", async (original) => ({ ...(await original<typeof import("motion/react")>()), useReducedMotionConfig: () => env.reduce }))
vi.mock("@/hooks/use-awake", () => ({ useAwake: () => true }))
vi.mock("@/vendor/reactbits/dither", () => ({
  default: ({ fps, disableAnimation }: { fps: number; disableAnimation: boolean }) => <canvas data-fps={fps} data-moving={String(!disableAnimation)} />,
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const unmounts: (() => void)[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.useRealTimers()
  env.reduce = false
})

function mount() {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<HomeDither />))
  unmounts.push(() => { act(() => root.unmount()); el.remove() })
  return el
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

it("draws at 8 fps, rests 30 s after the last input, and moves again at the next", async () => {
  const el = mount()
  await advance(1000)
  const canvas = () => el.querySelector("canvas")!
  expect(canvas().dataset.fps).toBe("8")
  expect(canvas().dataset.moving).toBe("true")

  await advance(20_000)
  act(() => { window.dispatchEvent(new Event("pointermove")) })
  await advance(20_000)
  expect(canvas().dataset.moving).toBe("true")
  await advance(10_100)
  expect(canvas().dataset.moving).toBe("false")

  act(() => { window.dispatchEvent(new Event("keydown")) })
  expect(canvas().dataset.moving).toBe("true")
  await advance(30_100)
  expect(canvas().dataset.moving).toBe("false")
  act(() => { window.dispatchEvent(new Event("wheel")) })
  expect(canvas().dataset.moving).toBe("true")
})

it("holds the band still while he types or scrolls, and moves it again once he stops", async () => {
  const el = mount()
  await advance(1000)
  const moving = () => el.querySelector("canvas")!.dataset.moving
  const press = (type: string) => act(() => { window.dispatchEvent(new Event(type)) })
  for (const type of ["keydown", "wheel"]) {
    press(type)
    expect(moving()).toBe("true")
    for (let i = 0; i < 10; i++) { await advance(100); press(type); expect(moving()).toBe("false") }
    await advance(600)
    expect(moving()).toBe("false")
    await advance(200)
    expect(moving()).toBe("true")
    await advance(1000)
  }
})

it("keeps the band still under Reduce Motion", async () => {
  env.reduce = true
  const el = mount()
  await advance(5000)
  expect(el.querySelector("canvas")).toBeNull()
  expect(el.querySelector(".home-dither-still")).not.toBeNull()
})
