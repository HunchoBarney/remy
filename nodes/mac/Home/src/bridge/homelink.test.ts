import { describe, expect, it } from "vitest"
import types from "./types.ts?raw"
import homeLink from "../../../Sources/Remy/HomeLink.swift?raw"

/** Home's own messages that the brain doesn't handle yet and the Mac doesn't relay; Home only shows their controls once the brain advertises them. */
const proposed = new Set(["device.control"])

describe("HomeLink", () => {
  it("relays or answers every message Home sends the brain, so none is dropped on a real Mac", () => {
    const union = types.slice(types.indexOf("export type BrainOut"), types.indexOf("export type NodeOut"))
    const sent = [...union.matchAll(/type: "([a-z.]+)"/g)].map((m) => m[1])
    const list = homeLink.slice(homeLink.indexOf("toBrain: Set<String> = ["), homeLink.indexOf("]", homeLink.indexOf("toBrain: Set<String> = [")))
    const relayed = new Set([...list.matchAll(/"([a-z.]+)"/g)].map((m) => m[1]))
    const answered = new Set([...homeLink.matchAll(/case ((?:"[a-z.]+"(?:, )?)+)/g)].flatMap((m) => [...m[1].matchAll(/"([a-z.]+)"/g)].map((n) => n[1])))
    expect(sent.length).toBeGreaterThan(20)
    expect(sent.filter((type) => !relayed.has(type) && !answered.has(type) && !proposed.has(type))).toEqual([])
  })
})
