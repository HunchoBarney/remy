import type { Note, NotesBridge } from "./notes"

const samples = [
  ["Visual direction", "For the launch, I want the first few seconds to feel like a printed poster coming to life.\n\n## Three references\n\nSoleil for scale, Tempo in motion for rhythm, and Echo for the way the colours overlap.\n\n## Next pass\n\n- [x] Try a quieter opening with Priya\n- [ ] Test the title against a dark background"],
  ["Soleil", "That enormous orange sun. Keep the margins quiet.\n\nInstagram inspiration: https://www.instagram.com/p/example-soleil/"],
  ["First run, fewer questions", "Start with a useful reply. Show the source beside the draft. Let them connect a second app later."],
  ["Tempo in motion", "The runner repeats, but the type stays perfectly still. Try this rhythm in the launch film."],
  ["A quiet morning in Kyoto", "Coffee by the river before the first train. Walk to the temple with Maya."],
  ["Echo", "An orange ribbon across the cover. Save this for the next print test."],
  ["Launch film", "Open with ten seconds of stillness. Priya’s notes in Visual direction are a good starting point."],
  ["Tokyo → Kyoto", "Book the morning train with Maya. Right side for Mt. Fuji. Leave room for two nights in Kyoto."],
  ["Review with Priya", "Visual direction and the new launch film. Test the type on a small screen."],
]

export function previewNotes(): NotesBridge {
  const now = Date.now()
  const versions = new Map<string, Note[]>()
  if (typeof location !== "undefined" && !new URLSearchParams(location.search).has("emptyNotes")) {
    samples.forEach(([title, body], i) => {
      const id = crypto.randomUUID()
      const editedAt = now - (i < 3 ? i * 3600000 : (i - 2) * 86400000)
      versions.set(id, [{ id, title, body, editedAt, createdAt: editedAt, version: 1, pinned: i === 0, trashed: false, links: [] }])
    })
  }
  return async request => {
    switch (request.op) {
      case "list": return { notes: [...versions.values()].map(list => list[0]) }
      case "history": return { notes: versions.get(request.id) ?? [] }
      case "save": {
        const old = versions.get(request.note.id) ?? []
        if (request.note.version !== (old[0]?.version ?? 0)) return { error: "conflict" }
        const note = { ...request.note, version: request.note.version + 1, editedAt: Date.now() }
        versions.set(note.id, [note, ...old].slice(0, 20))
        return { note }
      }
      case "export": {
        const link = document.createElement("a")
        link.href = URL.createObjectURL(new Blob([request.markdown], { type: "text/markdown" }))
        link.download = "Note.md"
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
        return { exported: true }
      }
    }
  }
}
