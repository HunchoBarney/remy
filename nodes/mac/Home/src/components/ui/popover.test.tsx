// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Button } from "./button"
import { Popover, PopoverContent, PopoverTrigger } from "./popover"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
beforeEach(() => {
  vi.useFakeTimers()
  root = createRoot(document.body.appendChild(document.createElement("div")))
  act(() => root.render(
    <section tabIndex={-1}>
      {["Project", "Team"].map((name) => (
        <Popover key={name}>
          <PopoverTrigger asChild><Button>{name}</Button></PopoverTrigger>
          <PopoverContent aria-label={name}><input aria-label={`Find a ${name}`} /></PopoverContent>
        </Popover>
      ))}
    </section>
  ))
})
afterEach(async () => { act(() => root.unmount()); await settle(); document.body.innerHTML = ""; vi.useRealTimers() })

const settle = () => act(() => vi.advanceTimersByTimeAsync(100))
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!
const open = (name: string) => act(async () => { button(name).focus(); button(name).click() })
const escape = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
const showing = () => [...document.querySelectorAll("[data-slot=popover-content]")].map((p) => p.getAttribute("aria-label"))
const focused = () => document.activeElement!.getAttribute("aria-label") ?? document.activeElement!.textContent

it("leaves the next picker open when it's opened just as this one goes", async () => {
  await open("Project")
  await settle()
  await escape()
  expect(showing()).toEqual([])
  await open("Team")
  await settle()
  expect(showing()).toEqual(["Team"])
  expect(focused()).toBe("Find a Team")
})

it("gives the focus back to its button when nothing else took it", async () => {
  await open("Project")
  await settle()
  await escape()
  await settle()
  expect(focused()).toBe("Project")
})

it("gives it back when only the box around the button has it", async () => {
  await open("Project")
  await settle()
  await escape()
  document.querySelector("section")!.focus()
  await settle()
  expect(document.activeElement).toBe(button("Project"))
})
