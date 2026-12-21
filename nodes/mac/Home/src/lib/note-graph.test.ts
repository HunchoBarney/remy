import { expect, it } from "vitest"
import type { Note } from "@/bridge/notes"
import { backlinks, noteGraph } from "./note-graph"

function note(id: string, title: string, body = ""): Note {
  return { id, title, body, createdAt: 0, editedAt: 0, version: 1, pinned: false, trashed: false, links: [] }
}

it("finds inbound title mentions on word boundaries and shared typed links, never self or trash", () => {
  const target = { ...note("1", "Print tests"), links: [{ kind: "event" as const, id: "7", label: "Design review" }] }
  const mention = note("2", "Press", "See [[PRINT tests]] and print tests.")
  const shared = { ...note("3", "Minutes"), links: target.links }
  const notes = [target, mention, shared, { ...mention, id: "4", trashed: true },
    note("5", "False match", "Reprint tests"), { ...shared, id: "6", links: [{ ...target.links[0], kind: "task" as const }] }]
  expect(backlinks(target, notes)).toEqual([mention, shared])
  expect(backlinks({ ...target, trashed: true }, notes)).toEqual([])
  const graph = noteGraph(notes, [])
  expect(graph.get("note:1")?.neighbors).toContain("note:2")
  expect(graph.get("topic:event:7")?.neighbors).toEqual(new Set(["note:1", "note:3"]))
  expect(graph.has("note:4")).toBe(false)
  expect(graph.has("topic:design")).toBe(false)
})

it("does not invent redundant topics for an explicit title mention", () => {
  const graph = noteGraph([note("1", "Print tests"), note("2", "Press", "See [[Print tests]].")], [])
  expect(graph.size).toBe(2)
  expect(graph.get("note:2")?.neighbors).toEqual(new Set(["note:1"]))
})

it("discovers topics from document content and shared sites without conflating note and fact IDs", () => {
  const notes = [note("1", "Print", "Kyoto https://www.example.org/one"), note("2", "Moodboard", "https://example.org/two")]
  const graph = noteGraph(notes, [{ id: "1", kind: "place", source: "saved", text: "Kyoto in May", at: 0 }])
  expect(graph.get("topic:kyoto")?.neighbors).toEqual(new Set(["note:1", "fact:1"]))
  expect(graph.get("topic:example.org")?.neighbors).toEqual(new Set(["note:1", "note:2"]))
  expect(graph.get("topic:https")).toBeUndefined()
})

it("keeps inline image payloads out of labels, topics, search and backlinks", () => {
  const uri = `data:image/png;base64,${"a".repeat(100000)}HiddenKeyword`
  const target = note("1", "HiddenKeyword")
  const picture = note("2", uri, `![](${uri})`)
  const graph = noteGraph([target, picture], [{ id: "1", kind: "note", source: "saved", text: uri, at: 0 }])
  expect(backlinks(target, [picture])).toEqual([])
  expect(graph.get("note:2")?.label).toBe("Untitled")
  expect(graph.get("note:2")?.search).not.toContain("hiddenkeyword")
  expect(graph.get("fact:1")?.label).not.toContain("data:")
  expect(graph.size).toBe(3)
})
