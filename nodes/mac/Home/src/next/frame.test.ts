// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { FRAME_KEY } from "@/bridge/snapshot"

const page = readFileSync("index.html", "utf8")
const [theme, frame] = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code)
const run = (code: string) => new Function(code)()
const app = "https://remy.test/assets/index-1.js"
const save = (more = {}) => localStorage.setItem(FRAME_KEY, JSON.stringify({ key: "home-a", app, html: '<div data-boot><div class="home-dither" data-theme="light"></div></div>', ...more }))
const shown = () => { document.getElementById("root")!.innerHTML = ""; run(frame); return document.querySelector("[data-boot]") !== null }

beforeEach(() => {
  document.documentElement.className = ""
  document.body.innerHTML = '<div id="root"></div>'
  const query = document.querySelector.bind(document)
  vi.spyOn(document, "querySelector").mockImplementation((s: string) => s.startsWith("script") ? { src: app } as never : query(s))
  window.remyHomeKey = "home-a"
  localStorage.setItem("remy.core", "on")
  save()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); delete window.remyHomeKey })

it("draws the kept frame before the app, only for the same home and build, with the new app on and Home open", () => {
  expect(shown()).toBe(true)
  window.remyHomeKey = "home-b"
  expect(shown()).toBe(false)
  window.remyHomeKey = null
  expect(shown()).toBe(false)
  window.remyHomeKey = "home-a"
  save({ app: "https://remy.test/assets/index-0.js" })
  expect(shown()).toBe(false)
  save()
  sessionStorage.setItem("remy.area", JSON.stringify({ key: "home-a", area: "notes" }))
  expect(shown()).toBe(false)
  sessionStorage.setItem("remy.area", JSON.stringify({ key: "home-a", area: "home" }))
  expect(shown()).toBe(true)
  localStorage.removeItem("remy.core")
  expect(shown()).toBe(false)
  localStorage.setItem("remy.core", "on")
  localStorage.setItem(FRAME_KEY, "{")
  expect(shown()).toBe(false)
  localStorage.removeItem(FRAME_KEY)
  expect(shown()).toBe(false)
})

it("has the theme the app will choose before anything is drawn, and the band in it", () => {
  const root = document.documentElement
  const opens = (choice: string | null, system: boolean, native = true) => {
    root.className = ""
    if (choice) localStorage.setItem("theme", choice); else localStorage.removeItem("theme")
    vi.stubGlobal("matchMedia", () => ({ matches: system }))
    vi.stubGlobal("webkit", native ? { messageHandlers: { remy: {} } } : undefined)
    run(theme)
    return [root.className, root.style.colorScheme]
  }
  expect(opens(null, true)).toEqual(["dark", "dark"])
  expect(opens(null, false)).toEqual(["light", "light"])
  expect(opens("light", true)).toEqual(["light", "light"])
  expect(opens(null, true, false)).toEqual(["light", "light"])
  expect(opens("dark", false)).toEqual(["dark", "dark"])
  shown()
  expect(document.querySelector(".home-dither")!.getAttribute("data-theme")).toBe("dark")
})

it("has the app's own background in both themes", () => {
  const css = readFileSync("src/index.css", "utf8")
  const [light, dark] = [...css.matchAll(/--background: (#\w+)/g)].map(([, color]) => color)
  expect(page).toContain(`html { background: ${light} } html.dark { background: ${dark} }`)
})
