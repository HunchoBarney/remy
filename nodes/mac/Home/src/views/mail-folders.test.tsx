// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MockBrain } from "@/bridge/mock"
import { type DeskScene, withMailDesk } from "@/bridge/mock-mail-desk"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MailPage } from "@/views/mail"

let root: Root | undefined
let page: HTMLElement

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 })
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth")
})

async function open(scene: DeskScene = "busy") {
  await act(async () => root?.unmount())
  page = document.body.appendChild(document.createElement("div"))
  const mock = new MockBrain()
  mock.setMode("live", "", "")
  const client = new RemyClient(withMailDesk(mock, scene, true))
  client.start()
  root = createRoot(page)
  await act(async () => root!.render(<RemyProvider client={client}><TooltipProvider><MailPage /></TooltipProvider></RemyProvider>))
  await vi.waitFor(() => act(async () => { expect(page.querySelector("[data-key]")).toBeTruthy(); expect(page.querySelector('[aria-label="Drafts"]')).toBeTruthy() }), 5_000)
}
const folders = () => page.querySelector('nav[aria-label="Mail"]')
const named = (name: string) => [...page.querySelectorAll<HTMLElement>("button")].find((one) => one.textContent === name || one.getAttribute("aria-label") === name)!
const press = (name: string) => act(async () => named(name).click())

test("one list of folders: five he uses, the rest under More, and hidden it's one named button that remembers", async () => {
  await open()
  const names = () => [...folders()!.querySelectorAll("button[title]")].map((one) => one.getAttribute("title"))
  expect(names().slice(3)).toEqual(["Inbox", "Needs reply", "Sent", "Drafts", "All mail"])
  await press("More")
  expect(names()).toEqual(expect.arrayContaining(["Starred", "Spam", "Trash", "Promotions", "Travel"]))
  await press("Hide folders")
  expect(folders()).toBeNull()
  expect(named("Folders").textContent).toBe("Folders")
  expect(localStorage.getItem("remy.mail.folders")).toBe("hidden")
  await open()
  expect(folders()).toBeNull()
  await press("Folders")
  expect(folders()).toBeTruthy()
}, 20_000)

test("with nothing open, every row beside the list opens its conversation or draft, and none is a promotion", async () => {
  await open()
  await vi.waitFor(() => act(async () => { expect(page.querySelector('section[aria-label="Needs you"] [aria-expanded]')).toBeTruthy() }), 5_000)
  const part = (name: string) => page.querySelector(`section[aria-label="${name}"]`)!
  const all = part("Needs you").querySelector<HTMLElement>("[aria-expanded]")
  if (all) await act(async () => all.click())
  const titles = [...part("Needs you").querySelectorAll("li"), ...part("Drafts").querySelectorAll("li")].map((one) => one.querySelector(".font-medium")!.textContent!)
  expect(titles.length).toBeGreaterThan(6)
  expect(titles.join()).not.toMatch(/off this weekend|harbor reopens|Partnership|Confirm your sign-in/)
  for (const title of ["Your December statement is ready", "Friday design sync", "Studio visit in January"]) {
    await act(async () => [...page.querySelectorAll<HTMLElement>("section li button")].find((one) => one.textContent!.includes(title))!.click())
    await vi.waitFor(() => act(async () => { expect(page.querySelector("[data-mail-reader] h2")?.textContent).toBe(title) }), 5_000)
    await press("Close")
  }
  await act(async () => [...page.querySelectorAll<HTMLElement>("section li button")].find((one) => one.textContent!.includes("Re: Interview loop notes"))!.click())
  await vi.waitFor(() => act(async () => { expect(page.querySelector<HTMLTextAreaElement>("[data-mail-writer] textarea")?.value).toMatch(/^In the Hiring folder/) }), 5_000)
}, 30_000)
