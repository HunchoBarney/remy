// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Devices } from "./device"
import { People } from "./person"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
const source = new MockWork("live")
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = "" })

async function open(Area: typeof People, ...messages: object[]) {
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: vi.fn(), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Area route={new Route()} /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => { for (const message of [{ type: "connection", state: "online" }, ...messages]) push(message as Inbound) })
  return { el, client, part: (title: string) => el.querySelector(`section[aria-label="${title}"]`)?.textContent }
}

it("finds what someone needs by the address they wrote from, whatever he calls them", async () => {
  const { client, el, part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [{ id: "f1", app: "gmail", kind: "reply", from: { name: "Linda Kang", handle: "linda@example.com" }, title: "Dinner on Sunday?", at: Date.now() }] })
  vi.spyOn(client.contacts, "snapshot").mockReturnValue({ ...client.contacts.snapshot(), status: "ready", mac: [{ id: "m", name: "O'Mum", organization: "", emails: ["Linda@example.com"], phones: [] }] })
  await act(async () => client.contacts.pin("mac:m"))
  expect(el.querySelector("h2")?.textContent).toBe("O'Mum")
  expect(part("Needs you")).toContain("Dinner on Sunday?")
})

it("lists under a computer only the projects and work that are on it", async () => {
  const { el, part } = await open(Devices, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, { id: "pc", kind: "windows", name: "PC", online: true }] })
  expect(part("Projects")).toContain("gaze-voice")
  expect(part("Coding")).toContain("Reconnect at once")
  await act(async () => [...el.querySelectorAll("nav button")].find((b) => b.textContent!.includes("PC"))!.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  await vi.waitFor(() => expect(part("Projects")).toBe("ProjectsremyC:\\Code\\remymain"))
  expect(part("Coding")).toBeUndefined()
})
