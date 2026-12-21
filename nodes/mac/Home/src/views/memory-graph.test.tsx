// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { MemoryGraph } from "./memory-graph"
import type { Fact } from "@/bridge/types"
import type { Note } from "@/bridge/notes"
import { previewNotes } from "@/bridge/preview-notes"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const facts: Fact[] = [
  { id: "1", kind: "note", source: "saved", at: 0, text: "Coffee in Tokyo" },
  { id: "2", kind: "place", source: "learned", at: 0, text: "Tokyo subway" },
]

const notes: Note[] = ["Coffee grinder", "Roasting", "Packing", "Deleted"].map((title, i) => ({
  id: String(i + 1), title, body: i === 1 ? "See Coffee grinder" : "", version: 1,
  pinned: false, trashed: i === 3, createdAt: 0, editedAt: 0, links: [],
}))

let root: ReturnType<typeof createRoot>
function mount(focus?: string, documents = notes, items = facts) {
  const onNote = vi.fn(), onFact = vi.fn()
  root = createRoot(document.body)
  act(() => root.render(<MemoryGraph notes={documents} facts={items} onNote={onNote} onFact={onFact} focus={focus} />))
  return { onNote, onFact }
}
afterEach(() => act(() => root.unmount()))

function node(label: string) {
  return document.querySelector<SVGGElement>(`[role="button"][aria-label="${label}"]`)
}

function press(label: string, key = "Enter") {
  act(() => { node(label)!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })) })
}

it("connects saved and learned facts through a navigable Tokyo topic", () => {
  const { onFact } = mount()
  expect(document.body.textContent).toContain("Coffee in Tokyo")
  expect(document.body.querySelector('[aria-label="Memory graph"] [aria-label="Tokyo"]')).not.toBeNull()
  press("Tokyo")
  expect(node("Packing")).toBeNull()
  press("Tokyo subway", " ")
  expect(onFact).toHaveBeenCalledWith("2")
  press("Tokyo", "Escape")
  expect(node("Packing")).not.toBeNull()
})

it("opens a note's local graph without leaking unrelated or trashed notes, then returns to all notes", () => {
  const { onNote, onFact } = mount("1")
  expect(node("Packing")).toBeNull()
  expect(node("Deleted")).toBeNull()
  press("Roasting")
  expect(onNote).toHaveBeenCalledWith("2")
  expect(onFact).not.toHaveBeenCalled()
  act(() => [...document.querySelectorAll("button")].find(button => button.textContent === "All notes")!.click())
  expect(node("Packing")).not.toBeNull()
  expect(node("Deleted")).toBeNull()
})

it("zooms and resets the graph with the keyboard", () => {
  mount()
  const transform = () => node("Packing")!.getAttribute("transform")
  const start = transform()
  press("Packing", "+")
  expect(transform()).not.toBe(start)
  press("Packing", "0")
  expect(transform()).toBe(start)
})

it("reveals leaf labels at closer zoom", () => {
  const pages = Array.from({ length: 28 }, (_, i) => ({ ...notes[0], id: `${i}`, title: `Sketch ${i}` }))
  mount(undefined, pages, [])
  const labels = () => document.querySelectorAll("svg text").length
  const distant = labels()
  press("Sketch", "+")
  expect(labels()).toBeGreaterThan(distant)
  press("Sketch", "0")
  expect(labels()).toBe(distant)
})

it("searches titles and body text locally, filters by kind, and resets", async () => {
  mount()
  const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  await act(async () => button("Graph settings").click())
  const search = document.querySelector<HTMLInputElement>('[aria-label="Search graph"]')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "coffee")
    search.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(node("Roasting")).not.toBeNull()
  expect(node("Coffee in Tokyo")).not.toBeNull()
  expect(node("Packing")).toBeNull()
  const facts = [...document.querySelectorAll("label")].find(label => label.textContent === "Facts")!
  act(() => facts.querySelector("button")!.click())
  expect(node("Coffee in Tokyo")).toBeNull()
  act(() => button("Reset graph settings").click())
  expect(node("Packing")).not.toBeNull()
  expect(node("Coffee in Tokyo")).not.toBeNull()
})

it("handles stale focus and no active data", () => {
  mount("4", [notes[3]], [])
  expect(document.body.textContent).toContain("Nothing yet")
  expect(document.querySelector('[aria-label="Zoom in"]')?.hasAttribute("disabled")).toBe(true)
})

it("fits a populated notebook on a solid canvas and labels hubs before leaves", async () => {
  const result = await previewNotes()({ op: "list" })
  if (!("notes" in result)) throw Error("Missing preview documents")
  mount(undefined, result.notes, facts)
  expect(document.querySelectorAll("[data-key]").length).toBeGreaterThanOrEqual(120)
  expect(document.querySelectorAll("svg line").length).toBeGreaterThanOrEqual(200)
  expect(document.querySelector('[aria-label="Memory graph"]')?.parentElement?.classList.contains("bg-background")).toBe(true)
  const labels = () => Array.from(document.querySelectorAll("svg text"), text => text.textContent)
  expect(labels().length).toBeGreaterThan(10)
  expect(labels()).not.toContainEqual(expect.stringContaining("…"))
  const circles = Array.from(document.querySelectorAll("[data-key] circle[fill-opacity]"), circle => Number(circle.getAttribute("r")))
  expect(Math.max(...circles)).toBeGreaterThan(Math.min(...circles) * 3)
})

it("shows complete long names without clipping at an arbitrary character count", () => {
  const title = "Passport expires in June 2027"
  mount(undefined, [{ ...notes[0], title }], [])
  expect(document.querySelector("svg text")?.textContent).toBe(title)
})
