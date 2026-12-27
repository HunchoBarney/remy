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
  ["Remy on paper", "Print tests for the Remy launch. Ask Priya about the cover stock."],
  ["Onboarding", "Remy should open straight to the first reply. No tour."],
  ["Meeting recap", "Priya likes the pacing of the Remy launch film. Trim the end titles."],
  ["App icon", "Remy at 16 pixels. Compare against the contrast sheet."],
  ["Voice cues", "Remy should sound friendly, not excited. Alex will record alternates."],
  ["Print tests", "Uncoated stock. Match the orange from Soleil and the blue from Tempo in motion."],
  ["Palette", "Orange, ink, soft cream. Print tests under daylight."],
  ["Foundry list", "Type specimens for Priya. Try the condensed cut for the end titles."],
  ["Title sequence", "Motion follows the music. Cut from a still frame to the Remy logo."],
  ["Match cuts", "Motion reference: Tokyo trains cutting to a runner."],
  ["End titles", "Keep the motion subtle and hold on Remy."],
  ["Motion studies", "Time the logo to two beats of the launch film."],
  ["Grain studies", "Photography scans for the title sequence. More texture in the shadows."],
  ["Contact sheets", "Photography picks from Japan. Send Priya the portraits."],
  ["35 mm", "Photography kit: camera, wide lens, film and batteries."],
  ["Light leaks", "Photography tests for the Echo print."],
  ["Coast drive", "Photography at dusk with Maya. Pack the wide lens."],
  ["Night walks", "Tokyo street photography. Look for reflections and neon."],
  ["Architecture walks", "Japan in October. Find the courtyard houses near the river."],
  ["Ando", "Architecture and light in Osaka. Reserve the museum."],
  ["Engawa", "Architecture of the threshold. Sketch the garden edge in Kyoto."],
  ["Courtyard houses", "Architecture books to borrow from Alex."],
  ["Bookshops", "Tokyo: visit the photography section upstairs. Japan architecture annual."],
  ["Osaka", "Japan rail connections. Dinner with Maya near the museum."],
  ["Station stamps", "Japan travel journal. Leave space for the Kyoto stamp."],
  ["Packing list", "Japan travel: adapter, passport, camera, sketchbook."],
  ["Carry-on", "Travel light. One bag for Japan, a pocket for film."],
  ["Flight alerts", "Travel reminders for the October trip. Check seats with Maya."],
  ["Weekend cabin", "Travel with Alex. Bring coffee, books and a wool blanket."],
  ["Train map", "Travel day from Osaka to Kyoto. Morning departure."],
  ["Roasters", "Coffee in Tokyo. Bring home a bag of the house blend."],
  ["Coffee grinder", "Dial in the new burrs for filter coffee."],
  ["Saturday cafés", "Coffee after the long run. Try the patio by the park."],
  ["Morning loop", "Coffee at eight, then a lap around the lake with Maya."],
  ["Brew ratios", "18 grams of coffee to 300 grams of water."],
  ["Espresso", "Coffee notes from Alex: lower the temperature."],
  ["Food market", "Japanese pickles, tea and sea salt for dinner."],
  ["Dinner menu", "Food for six: roast squash, rice, citrus and tea."],
  ["Places to try", "Food in Kyoto. Maya sent two tiny noodle shops."],
  ["Dinner with Maya", "Food market on Sunday. Buy fresh pasta and lemons."],
  ["Birthday plans", "Dinner with Maya in March. Reserve the window table."],
  ["Sunday reset", "Routines: plan meals and check the travel calendar."],
  ["Long run", "Routines for marathon training. Add a mile on Sunday."],
  ["Warm-up", "Routines before the gym. Five minutes of stretching."],
  ["Meal prep", "Routines for Monday. Pack lunch after dinner."],
  ["Screen break", "Routines for focus. Walk away from the workspace every hour."],
  ["Studio desk", "Workspace sketch for Alex. The lamp needs a longer arm."],
  ["Bookshelf", "Workspace storage. Architecture books above the turntable."],
  ["Monitor stand", "Workspace dimensions: 90 cm wide. Leave room for speakers."],
  ["Keyboard", "Workspace shortcuts. Remy opens with a single chord."],
  ["Cable routing", "Workspace plan for the studio desk. Hide the audio cables."],
  ["Vinyl shops", "Sound research in Tokyo. Look for ambient pressings."],
  ["Listening list", "Sound references for the Remy launch film. Alex suggested tape loops."],
  ["Room tone", "Sound test: record the empty studio on Sunday."],
  ["Field recordings", "Sound diary from Japan. Kyoto station and the river path."],
  ["Speaker placement", "Sound reflections from the bookshelf. Move the pair closer."],
  ["Piano session", "Sound and motion test for Priya. Start at half speed."],
  ["Reading list", "Books on architecture, photography and sound."],
  ["Sketchbook", "Print the courtyard houses on vellum. Add the palette."],
  ["Contrast sheet", "Remy type and icon tests at small sizes."],
  ["Foley", "Sound of paper folding for the title sequence."],
  ["Lighting plan", "Photography setup in the studio. One lamp from above."],
  ["Team lunch", "Food order for the Remy review with Alex."],
  ["Race calendar", "Routines with Maya: a long run every other weekend."],
  ["Pottery class", "Dinner plates for the food market stall."],
  ["Camera bag", "Travel padding for the wide lens and 35 mm film."],
  ["Spring bulbs", "Garden bed by the fence. Plant tulips in November."],
  ["Tomatoes", "Garden harvest for the Sunday dinner menu."],
  ["Herb pots", "Garden seedlings: basil, chives and mint."],
  ["Patio chairs", "Garden seating for two. Cedar instead of metal."],
  ["Drip line", "Garden watering while we travel. Replace the timer."],
  ["Tea house", "Garden architecture outside Kyoto. Sketch the entrance."],
  ["Lemon tree", "Maya recommends a sheltered spot in the garden."],
  ["Studio day", "Remy photo shoot with Maya, soft lighting by the window."],
  ["Navigation", "Remy should remember the workspace when it opens."],
  ["Ship checklist", "Remy launch build, accessibility and keyboard pass."],
]

export function previewNotes(): NotesBridge {
  const now = Date.now()
  const versions = new Map<string, Note[]>()
  if (typeof location !== "undefined" && !new URLSearchParams(location.search).has("emptyNotes")) {
    samples.forEach(([title, body], i) => {
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`
      const editedAt = now - (i < 3 ? i * 3600000 : (i - 2) * 86400000)
      versions.set(id, [{ id, title, body, editedAt, createdAt: editedAt, version: 1, pinned: i === 0, trashed: false, links: [] }])
    })
  }
  return async request => {
    switch (request.op) {
      case "list": return { notes: [...versions.values()].map(list => list[0]), canDelete: true }
      case "delete": {
        const current = versions.get(request.note.id)?.[0]
        if (!current?.trashed || current !== request.note) return { error: "conflict" }
        versions.delete(current.id)
        return { deleted: current.id, version: current.version }
      }
      case "history": return { notes: versions.get(request.id) ?? [], missing: !versions.has(request.id) }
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
