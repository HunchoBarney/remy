import { describe, expect, it, vi } from "vitest"
import { markdown, matchingNotes, Notebook, type Note, type NotesBridge, type NotesReply } from "./notes"

const original: Note = {
  id: "a", version: 1, title: "Visual direction", body: "Instagram inspiration\n\n- [ ] Paint",
  pinned: false, trashed: false, links: [], createdAt: 1, editedAt: 1,
}

describe("Mac notebook", () => {
  it("doesn't acknowledge a later edit with the first save receipt or repeat a save on close", async () => {
    let resolve!: (reply: NotesReply) => void
    const promise = new Promise<NotesReply>(done => { resolve = done })
    const sent: Note[] = []
    const request: NotesBridge = async r => {
      if (r.op !== "save") return { notes: [original] }
      sent.push(r.note)
      return sent.length === 1 ? promise : { note: { ...r.note, version: 3 } }
    }
    const book = new Notebook("owner", request)
    await book.load()
    book.edit("a", { title: "Edited" })
    const first = book.flush()
    book.edit("a", { body: "Newer text" })
    const close = book.flush()
    expect(sent).toHaveLength(1)
    resolve({ note: { ...sent[0], version: 2 } })
    expect(await first).toBe(true)
    expect(await close).toBe(true)
    expect(sent[1]).toMatchObject({ version: 2, title: "Edited", body: "Newer text" })
    expect(book.get().notes[0]).toMatchObject({ version: 3, body: "Newer text" })
    expect(await book.flush()).toBe(true)
    expect(sent).toHaveLength(2)
  })

  it("keeps a failed edit in memory, blocks close and only retries on request", async () => {
    const request = vi.fn<NotesBridge>().mockResolvedValueOnce({ notes: [original] })
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce({ note: { ...original, pinned: true, version: 2 } })
    const book = new Notebook("a", request)
    await book.load()
    book.edit("a", { pinned: true })
    expect(await book.flush()).toBe(false)
    expect(book.get().saves.a).toBe("unavailable")
    expect(book.get().notes[0].pinned).toBe(true)
    expect(await book.flush()).toBe(false)
    expect(request).toHaveBeenCalledTimes(2)
    await book.save("a")
    expect(await book.flush()).toBe(true)
    expect(book.get().notes[0].version).toBe(2)
  })

  it("does not show a never-saved note as saved after discarding failed edits", async () => {
    const book = new Notebook("owner", async r => r.op === "save" ? { error: "unavailable" } : { notes: [original] })
    await book.load()
    const id = book.create("Copied fact")
    book.edit(id, { title: "Draft title" })
    expect(await book.flush()).toBe(false)
    book.discard(id)
    expect(book.get().notes).toEqual([original])
    book.edit(original.id, { title: "Unsaved title" })
    expect(await book.flush()).toBe(false)
    book.discard(original.id)
    expect(book.get().notes).toEqual([original])
    expect(await book.flush()).toBe(true)
  })

  it("keeps both versions after another writer wins instead of overwriting it", async () => {
    const newer = { ...original, version: 2, body: "Other writer" }
    const book = new Notebook("a", async request => {
      if (request.op === "save") return request.note.id === "a" ? { error: "conflict" } : { note: { ...request.note, version: 1 } }
      return { notes: [request.op === "history" ? newer : original] }
    })
    await book.load()
    book.edit("a", { body: "My edit" })
    expect(await book.flush()).toBe(false)
    const copy = await book.recover("a")
    expect(await book.flush()).toBe(true)
    expect(book.get().notes.find(n => n.id === copy)?.body).toBe("My edit")
    expect(book.get().notes.find(n => n.id === "a")).toEqual(newer)
  })

  it("requires a capable session, a saved Trash selection and one press per deletion", async () => {
    const trash = { ...original, trashed: true }
    const request = vi.fn<NotesBridge>().mockResolvedValueOnce({ notes: [trash] })
      .mockResolvedValueOnce({ notes: [trash, { ...original, id: "b" }], canDelete: true })
    const old = new Notebook("old", request)
    await old.load()
    await old.deletePermanently(trash)
    let current = true
    const book = new Notebook("new", request, () => current)
    await book.load()
    await book.deletePermanently({ ...trash })
    await book.deletePermanently(book.get().notes[1])
    current = false
    await book.deletePermanently(trash)
    current = true
    book.edit("a", { trashed: false })
    await book.deletePermanently(trash)
    book.discard("a")
    expect(request).toHaveBeenCalledTimes(2)
    let settle!: (reply: NotesReply) => void
    request.mockReturnValueOnce(new Promise<NotesReply>(done => { settle = done }))
    const deletion = book.deletePermanently(trash)
    await book.deletePermanently(trash)
    book.edit("a", { trashed: false })
    book.edit("b", { pinned: true })
    expect(book.get().notes.find(n => n.id === "a")).toBe(trash)
    expect(request).toHaveBeenCalledTimes(3)
    settle({ deleted: "a", version: 1 })
    await deletion
    expect(book.get().notes).toEqual([expect.objectContaining({ id: "b", pinned: true })])
    book.discard("b")
  })

  it("rechecks the original note after a failed or mismatched receipt without replaying deletion", async () => {
    const trash = { ...original, trashed: true }
    const request = vi.fn<NotesBridge>().mockResolvedValueOnce({ notes: [trash], canDelete: true })
      .mockResolvedValueOnce({ deleted: "b", version: 1 }).mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ error: "conflict" }).mockResolvedValueOnce({ notes: [{ ...original, version: 2 }] })
    const book = new Notebook("owner", request)
    await book.load()
    expect(await book.deletePermanently(trash)).toContain("Couldn’t verify")
    expect(book.get().notes).toEqual([trash])
    expect(await book.deletePermanently(trash)).toContain("restored")
    expect(book.get().notes).toEqual([{ ...original, version: 2 }])
    expect(request.mock.calls.map(([r]) => r.op)).toEqual(["list", "delete", "history", "delete", "history"])
  })

  it("does not report failed cleanup as success just because no versions remain", async () => {
    const trash = { ...original, trashed: true }
    const request = vi.fn<NotesBridge>().mockResolvedValueOnce({ notes: [trash], canDelete: true })
      .mockResolvedValueOnce({ error: "unavailable" }).mockResolvedValueOnce({ notes: [], missing: false })
      .mockRejectedValueOnce(new Error("lost receipt")).mockResolvedValueOnce({ notes: [] })
      .mockRejectedValueOnce(new Error("lost receipt")).mockResolvedValueOnce({ notes: [], missing: true })
    const book = new Notebook("owner", request)
    await book.load()
    expect(await book.deletePermanently(trash)).toContain("Couldn’t verify")
    expect(book.get().notes).toEqual([trash])
    expect(await book.deletePermanently(trash)).toContain("Couldn’t verify")
    expect(book.get().notes).toEqual([trash])
    expect(await book.deletePermanently(trash)).toBeUndefined()
    expect(book.get().notes).toEqual([])
  })

  it("saves a conflicting edit as a new note if another window deleted the original", async () => {
    const request = vi.fn<NotesBridge>().mockResolvedValueOnce({ notes: [original] })
      .mockResolvedValueOnce({ error: "conflict" }).mockResolvedValueOnce({ notes: [] })
    const book = new Notebook("owner", request)
    await book.load()
    book.edit("a", { body: "Unsent edit" })
    await book.flush()
    const id = await book.recover("a")
    expect(id).not.toBe("a")
    expect(book.get().notes).toEqual([expect.objectContaining({ id, body: "Unsent edit", version: 0 })])
    book.discard(id!)
  })

  it("matches only the selected collection offline and exports portable Markdown without metadata", () => {
    const trash = { ...original, id: "b", trashed: true }
    const pin = { ...original, id: "c", pinned: true, links: [{ kind: "event" as const, id: "local-only", label: "Print review" }] }
    const notes = [original, trash, pin]
    expect(matchingNotes(notes, "INSPIRATION visual")).toEqual([pin, original])
    expect(matchingNotes(notes, "review")).toEqual([pin])
    expect(matchingNotes(notes, "paint", true)).toEqual([trash])
    expect(markdown(pin)).toBe(`# Visual direction\n\n${original.body}`)
  })
})
