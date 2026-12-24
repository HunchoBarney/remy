// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import { RemyClient, type RemyState } from "@/bridge/client"
import type { FeedItem, MailRow } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { HomeMail } from "./home-mail"

const key = "a".repeat(64)
const row = (id: string, name: string, mail_kind = "person", more: Partial<MailRow> = {}): MailRow =>
  ({ id, app: "gmail", kind: "reply", from: { name }, title: `About ${id}`, at: 1_000 - Number(id), mail_kind, matters: mail_kind === "person", ...more })
const ok = [{ slug: "gmail", key, channel: "feed" as const, status: "ok" as const, checked_at: 1 }]

function show(state: Partial<RemyState>, saved?: Parameters<RemyClient["contacts"]["keep"]>[0]) {
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  client.contacts.keep(saved)
  client.state = { ...client.state, connection: "online", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key, status: "connected" }] }],
    loaded: { ...client.state.loaded, feed: true, apps: true }, checks: ok, ...state }
  const el = document.createElement("div")
  el.innerHTML = renderToStaticMarkup(<RemyProvider client={client}><HomeMail needs={2} /></RemyProvider>)
  return { names: [...el.querySelectorAll("li[data-item]")].map((li) => li.getAttribute("data-item")), text: el.textContent ?? "", reading: el.querySelector('[aria-label="Reading mail"]') !== null }
}

it("puts what matters first and says what the rest is, with nothing left out", () => {
  const mail = [...Array.from({ length: 10 }, (_, i) => row(String(i + 1), "Shop", "promotion")), row("20", "Mom"), row("21", "Dana")]
  const { names, text } = show({ mail })
  expect(names).toHaveLength(8)
  expect(names).toEqual(expect.arrayContaining(["20", "21"]))
  expect(text).toContain("Show 4 more")
  expect(text).toContain("4 promotions")
})

it("lists older mail that matters above newer mail that doesn't, and says when the inbox holds more", () => {
  const mail = [...Array.from({ length: 10 }, (_, i) => row(String(i + 1), "Shop", "promotion", { unread: true })), row("20", "Mom")]
  expect(show({ mail }).names[0]).toBe("20")
  expect(show({ mail }).text).toContain("10 unread")
  expect(show({ mail, mailMore: true }).text).toContain("10+ unread")
})

it("doesn't repeat what Needs you already shows", () => {
  const need: FeedItem = { id: "1", app: "gmail", kind: "reply", title: "About 1", at: 999, reply_expected: true }
  expect(show({ feed: [need], mail: [row("1", "Mom"), row("2", "Dana")] }).names).toEqual(["2"])
})

it("never calls an inbox empty before Gmail has answered", () => {
  const fresh = show({ mail: [], checks: [] })
  expect([fresh.reading, fresh.text.includes("Inbox empty")]).toEqual([true, false])
  expect(show({ mail: [], reading: ["gmail"] }).reading).toBe(true)
  expect(show({ mail: [] }).text).toContain("Inbox empty")
})

it("leaves a failed read to the line above, and stays away without a mailbox", () => {
  expect(show({ mail: [], partial: ["gmail"], checks: [{ ...ok[0], status: "failed" }] }).text).toBe("")
  expect(show({ mail: [row("1", "Mom")], apps: [] }).text).toBe("")
})

it("calls a sender what he saved them as, by their address alone", () => {
  const mail = [row("1", "Marcus Bell", "person", { from: { name: "Marcus Bell", id: "marcus@example.com" } }), row("2", "Marcus Bell", "person", { from: { name: "Marcus Bell", id: "other@example.com" } })]
  const { text } = show({ mail }, [{ id: "con", name: "Zelda Quill", emails: [{ value: "marcus@example.com" }], phones: [] }])
  expect(text.match(/Zelda Quill/g)).toHaveLength(1)
  expect(text.match(/Marcus Bell/g)).toHaveLength(1)
})
