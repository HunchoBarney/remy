// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { toast } from "sonner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import type { Answer, Command } from "@/work/model"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { Contact } from "@/lib/contacts"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { useWork, WorkProvider, WorkStore } from "@/work/store"
vi.mock("@/lib/picture", () => ({ squarePicture: () => new Promise((done) => setTimeout(() => done("data:image/jpeg;base64,AAAA"), 200)) }))
import { fieldsFrom, newContact } from "./contact-edit"
import { People } from "./person"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let push: (message: Inbound) => void, root: Root, source: MockWork, route: Route, client: RemyClient, el: HTMLElement, sent: ReturnType<typeof vi.fn<(message: Outbound) => void>>
const refused = vi.fn()
/** What the window does for People: hands it the contacts he saved. */
function Kept() {
  const work = useWork()
  client.contacts.keep(work.contacts, source.photo)
  return null
}
beforeEach(async () => {
  source = new MockWork("live")
  source.delay = 10
  route = new Route({ area: "contacts" })
  sent = vi.fn<(message: Outbound) => void>()
  client = new RemyClient({ send: sent, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source, refused)}><Kept /><People route={route} container={el} /><Toaster /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => { for (const message of [
    { type: "connection", state: "online" },
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [], contacts: [{ id: "m1", app: "gmail", handle: "linda@example.com", name: "Linda Kang", title: "Dinner on Sunday?", at: Date.now() }] },
  ]) push(message as Inbound) })
})
afterEach(() => { toast.dismiss(); act(() => root.unmount()); document.body.innerHTML = ""; refused.mockClear() })

const card = () => document.querySelector<HTMLElement>("[role=dialog]")
const named = (b: Element) => b.getAttribute("aria-label") ?? b.textContent!.trim()
const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((b) => named(b) === name)
const settle = (ms = 60) => act(() => new Promise<void>((done) => setTimeout(done, ms)))
const press = async (name: string) => { await act(async () => button(name)!.click()); await settle() }
const field = (name: string) => [...card()!.querySelectorAll<HTMLInputElement>("input, textarea")].find((f) => f.getAttribute("aria-label") === name || card()!.querySelector(`label[for="${f.id}"]`)?.textContent === name)!
const type = (name: string, text: string) => act(async () => {
  const box = field(name)
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, text)
  box.dispatchEvent(new Event("input", { bubbles: true }))
})
/** The card has faded out. */
const gone = async () => { for (let n = 0; card() && n < 20; n++) await settle(); expect(Boolean(card()), "the form is still open").toBe(false) }
const contacts = () => source.read().contacts!
const shown = () => el.querySelector("h2")?.textContent
const pick = (id: string) => act(async () => client.contacts.select(id))

it("adds someone and opens them", async () => {
  await press("New contact")
  expect(button("Save")!.disabled).toBe(true)
  await type("Name", "Nadia Osei")
  await type("Job title", "Buyer")
  await type("Company", "Harbour Books")
  await type("Email", "nadia@")
  await press("Save")
  expect(card()!.textContent).toContain("Not an email address")
  await type("Email", "nadia@example.com")
  await press("Save")
  expect(contacts().filter((c) => c.name === "Nadia Osei")).toMatchObject([{ emails: [{ value: "nadia@example.com" }] }])
  await gone()
  expect(shown()).toBe("Nadia Osei")
  expect(el.querySelector("header p")?.textContent).toBe("Buyer, Harbour Books")
})

it("keeps what he typed when the form closes by accident, and drops it on Cancel", async () => {
  await press("New contact")
  await type("Name", "Nadia Osei")
  await act(async () => route.close({ area: "contacts" }))
  await act(async () => route.go(newContact))
  expect(field("Name").value).toBe("Nadia Osei")
  await press("Cancel")
  await press("New contact")
  expect(field("Name").value).toBe("")
})

it("adds someone known only from mail with the address they wrote from", async () => {
  await pick("email:linda@example.com")
  await press("Add to contacts")
  expect([field("Name").value, field("Email").value]).toEqual(["Linda Kang", "linda@example.com"])
  await press("Save")
  expect(contacts().find((c) => c.name === "Linda Kang")).toMatchObject({ emails: [{ value: "linda@example.com" }] })
  expect(shown()).toBe("Linda Kang")
  expect(button("Edit")).toBeDefined()
  expect(button("Add to contacts")).toBeUndefined()
})

it("fills in someone whose mail arrives after the form opened", async () => {
  await act(async () => route.go({ ...newContact, id: "email:sam@example.com" }))
  expect(field("Name").value).toBe("")
  await act(async () => push({ type: "feed", items: [], contacts: [{ id: "m2", app: "gmail", handle: "sam@example.com", name: "Sam Reyes", title: "Keys", at: Date.now() }] } as Inbound))
  expect([field("Name").value, field("Email").value]).toEqual(["Sam Reyes", "sam@example.com"])
})

it("changes someone he saved, and Undo puts back what was there", async () => {
  const [{ id, name }] = contacts()
  await pick("saved:" + id)
  await press("Edit")
  expect(button("Save")!.disabled, "nothing changed yet").toBe(true)
  await type("Name", "Elena F.")
  await press("Save")
  expect(shown()).toBe("Elena F.")
  await press("Undo")
  expect(contacts().find((c) => c.id === id)!.name).toBe(name)
})

it("deletes someone, and Undo brings the same person back", async () => {
  const [was] = contacts()
  await pick("saved:" + was.id)
  await press("Edit")
  await press("Delete contact")
  expect(contacts().some((c) => c.id === was.id)).toBe(false)
  expect(shown()).not.toBe(was.name)
  await press("Undo")
  expect(contacts().find((c) => c.id === was.id)).toMatchObject({ name: was.name, emails: was.emails })
  expect(shown()).toBe(was.name)
})

it("points out someone he has already before he adds them twice", async () => {
  const [was] = contacts()
  await press("New contact")
  await type("Name", was.name)
  expect(card()!.textContent).toContain("is already in People")
  await press("Open")
  await gone()
  expect(shown()).toBe(was.name)
})

it("sends a Mac card to the Contacts app, and offers no form for it", async () => {
  await act(async () => client.contacts.set({ status: "ready", mac: [{ id: "A-1:ABPerson", name: "Omar Reyes", organization: "", emails: ["omar@example.com"], phones: [] }] }))
  await pick("mac:A-1:ABPerson")
  expect([shown(), button("Edit"), button("Add to contacts")]).toEqual(["Omar Reyes", undefined, undefined])
  await press("Edit in Contacts")
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: "contacts.open", how: "card", to: "A-1:ABPerson" }))
})

it("leaves him where he went while a save was on its way", async () => {
  source.delay = 300
  await press("New contact")
  await type("Name", "Nadia Osei")
  await act(async () => button("Save")!.click())
  await act(async () => route.close({ area: "contacts" }))
  await act(async () => route.go({ area: "mail" }))
  await settle(500)
  expect(route.read()).toEqual({ area: "mail" })
  expect(contacts().some((c) => c.name === "Nadia Osei")).toBe(true)

  await act(async () => route.go(newContact))
  await type("Name", "Ivo Petrov")
  await act(async () => button("Save")!.click())
  await act(async () => route.close({ area: "contacts" }))
  await act(async () => route.go({ area: "contacts", page: "edit", id: "con_rose" }))
  await type("Company", "Harbour Books")
  await settle(500)
  expect(contacts().some((c) => c.name === "Ivo Petrov")).toBe(true)
  expect([route.read().id, field("Company").value]).toEqual(["con_rose", "Harbour Books"])
})

it("keeps what he types while a picture is made ready", async () => {
  await press("New contact")
  await type("Name", "Na")
  const file = card()!.querySelector<HTMLInputElement>("input[type=file]")!
  Object.defineProperty(file, "files", { value: [new File(["x"], "nadia.png", { type: "image/png" })], configurable: true })
  await act(async () => { file.dispatchEvent(new Event("change", { bubbles: true })) })
  await type("Name", "Nadia Osei")
  await type("Company", "Harbour Books")
  await settle(300)
  expect([field("Name").value, field("Company").value, Boolean(button("Change picture"))]).toEqual(["Nadia Osei", "Harbour Books", true])
})

it("adds someone once when the first try got no answer and he changed the form since", async () => {
  const run = source.run
  source.run = async (command: Command): Promise<Answer> => { await run(command); throw new Error("Remy didn’t confirm that.") }
  await press("New contact")
  await type("Name", "Nadia Osei")
  await press("Save")
  expect(field("Name").value).toBe("Nadia Osei")
  const made = contacts().find((c) => c.name === "Nadia Osei")!
  source.run = async (command: Command) => (command.type === "contact.create" ? { id: made.id } : run(command))
  await type("Company", "Harbour Books")
  await press("Save")
  await gone()
  expect(contacts().filter((c) => c.name === "Nadia Osei")).toEqual([{ ...made, company: "Harbour Books" }])
})

it("keeps Undo until it gets there, and drops it in another home", async () => {
  const [was] = contacts()
  await pick("saved:" + was.id)
  await press("Edit")
  await press("Delete contact")
  const run = source.run
  source.run = async () => { throw new Error("Remy is offline. Nothing was sent.") }
  await press("Undo")
  await settle(400)
  source.run = run
  await press("Undo")
  expect(contacts().find((c) => c.id === was.id)?.name).toBe(was.name)

  await settle(400)
  await press("Edit")
  await press("Delete contact")
  expect(button("Undo")).toBeDefined()
  await act(async () => (client as unknown as { forgetSaved(): void }).forgetSaved())
  await settle(500)
  expect(button("Undo")).toBeUndefined()
})

it("keeps everyone he deleted until each is back, also when Remy refuses or he goes on", async () => {
  const [one, two] = contacts()
  const undo = (name: string) => [...document.querySelectorAll<HTMLElement>("[data-sonner-toast]")].find((t) => t.textContent!.includes(name))?.querySelector<HTMLButtonElement>("[data-button]")
  const remove = async (id: string) => { await pick("saved:" + id); await press("Edit"); await press("Delete contact"); await settle(400) }
  await remove(one.id)
  const run = source.run
  source.run = async () => { throw Object.assign(new Error("Remy hit an error on its side, and nothing was changed. Try again."), { code: "refused" }) }
  await act(async () => undo(one.name)!.click())
  await settle(400)
  source.run = run
  await remove(two.id)
  expect([undo(one.name), undo(two.name)].map(Boolean)).toEqual([true, true])
  await act(async () => undo(two.name)!.click())
  await settle(400)
  await act(async () => undo(one.name)!.click())
  await settle(400)
  expect(contacts().map((c) => c.name).sort()).toEqual([one.name, two.name].sort())
})

it("fills in no more of a name than can be kept", async () => {
  expect(fieldsFrom({ ids: [], name: "N".repeat(300), emails: [], phones: [] } as unknown as Contact).name).toHaveLength(200)
})

it("offers Email only for an address it can write to", async () => {
  const rose = contacts().find((c) => c.id === "con_rose")!
  await pick("saved:" + rose.id)
  expect(button("Email")).toBeDefined()
  await press("Edit")
  await type("Email", "jörg@exämple.de")
  await press("Save")
  await gone()
  expect(el.textContent).toContain("jörg@exämple.de")
  expect([button("Email"), button("Email jörg@exämple.de")]).toEqual([undefined, undefined])
})
