// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { setDither } from "@/lib/dither"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.restoreAllMocks()
})

const theme = vi.hoisted(() => ({ resolvedTheme: "dark" }))
vi.mock("next-themes", () => ({ useTheme: () => theme }))

it("shows the themed still immediately while the background loads, unless turned off", () => {
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  const draw = () => act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose(); setDither(true) })
  for (const mode of ["dark", "light"]) {
    theme.resolvedTheme = mode
    draw()
    expect(el.querySelector(`.home-dither[data-theme=${mode}] > .home-dither-band > .home-dither-still`)).not.toBeNull()
    expect(el.querySelector(".home-dither[data-live], .home-dither canvas")).toBeNull()
  }
  act(() => setDither(false))
  expect(el.querySelector(".home-dither")).toBeNull()
})
