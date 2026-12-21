import { expect, it } from "vitest"
import { RemyClient } from "./client"
import type { Inbound, Outbound } from "./types"
import homeLink from "../../../Sources/Remy/HomeLink.swift?raw"

it("does not ask for an address book on startup or forward a local request to Brain", () => {
  const sent: Outbound[] = []
  let push = (_: Inbound) => {}
  const client = new RemyClient({ send: message => sent.push(message), subscribe: fn => { push = fn; return () => {} } })
  client.start()
  push({ type: "connection", state: "online" })
  expect(sent.some(m => m.type === "contacts.mac")).toBe(false)
  expect(sent.find(m => m.type === "feed.get")).toMatchObject({ contacts: true })
  expect(homeLink.split("private static let loads")[0]).not.toContain('"contacts.mac"')
  expect(homeLink).toContain('case "contacts.mac":')
  client.dispose()
})
