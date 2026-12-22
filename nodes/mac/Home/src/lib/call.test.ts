import { afterEach, expect, it, vi } from "vitest"
import type { RemyClient } from "@/bridge/client"
import { callPerson, dialable, emailPerson, messagePerson } from "./call"
import { MAIL_CAPABILITY } from "./mail"

const client = (features: string[] = []) => ({ send: vi.fn(), state: { features } })
const as = (fake: ReturnType<typeof client>) => fake as unknown as RemyClient
afterEach(() => { vi.unstubAllGlobals() })

it("dials plain numbers and nothing that could change a phone's settings", () => {
  expect(dialable("+1 (415) 555-0106")).toBe("+14155550106")
  expect(dialable("415.555.0106 ext. 9")).toBe("4155550106")
  for (const bad of ["*72 4155550106", "#31#4155550106", "1-800-FLOWERS", "tel:4155550106", "", "12", "+", "javascript:1"]) expect(dialable(bad), bad).toBeUndefined()
})

it("asks the Mac for a named way to reach them, never for a link", () => {
  const fake = client()
  callPerson(as(fake), "(415) 555-0106")
  callPerson(as(fake), "(415) 555-0106", "facetime")
  messagePerson(as(fake), "ana@example.com")
  callPerson(as(fake), "*72")
  messagePerson(as(fake), "ana@example.com?body=hi there")
  expect(fake.send.mock.calls.map(([message]) => message)).toEqual([
    { type: "contacts.open", how: "call", to: "4155550106" }, { type: "contacts.open", how: "facetime", to: "4155550106" }, { type: "contacts.open", how: "message", to: "ana@example.com" },
  ])
})

it("does nothing without his press", () => {
  vi.stubGlobal("navigator", { userActivation: { isActive: false } })
  const fake = client()
  callPerson(as(fake), "+14155550106")
  expect(fake.send).not.toHaveBeenCalled()
})

it("writes in Remy's Mail when there is one, else in the Mac's mail app", () => {
  const events: unknown[] = []
  vi.stubGlobal("window", { dispatchEvent: (event: CustomEvent) => events.push(event.detail) })
  const old = client(), fresh = client([MAIL_CAPABILITY])
  emailPerson(as(old), "ana@example.com")
  emailPerson(as(old), "ana@example.com?bcc=x@example.com&")
  expect(old.send.mock.calls).toEqual([[{ type: "open", target: "mailto:ana%40example.com" }, "open"]])
  emailPerson(as(fresh), "ana@example.com")
  expect(fresh.send).not.toHaveBeenCalled()
  expect(events).toEqual([{ kind: "compose", to: ["ana@example.com"] }])
})
