import { expect, it } from "vitest"
import { UnsentFiles, type Shelf } from "./unsent-files"

/** This Mac's shelf, which outlives the page. */
function shelf() {
  const kept = new Map<string, Parameters<Shelf["put"]>[1]>()
  const on: Shelf = {
    put: async (id, one) => void kept.set(id, one), get: async (id) => kept.get(id), drop: async (ids) => ids.forEach((id) => kept.delete(id)),
    only: async (ids, key) => { for (const [id, one] of kept) if (!ids.has(id) || one.key !== key) kept.delete(id) },
  }
  return { on, kept }
}
const png = () => new File([Uint8Array.from("\x89PNG\r\n\x1a\nrest", (letter) => letter.charCodeAt(0))], "Screen.png", { type: "image/png" })
const words = async (blob?: Blob) => blob && blob.text()

it("has what he added after the window closes, for the same home only", async () => {
  const mac = shelf(), first = new UnsentFiles("home-a", mac.on)
  const note = await first.add(new File(["Ship it"], "notes.md", { type: "text/markdown" }))
  expect(note).toMatchObject({ name: "notes.md", type: "text/markdown", size: 7, text: true })
  const next = new UnsentFiles("home-a", mac.on)
  next.begin([note.id])
  expect(await words(await next.read(note.id))).toBe("Ship it")
  expect(await new UnsentFiles("home-b", mac.on).read(note.id)).toBeUndefined()
})

it("lets go of files no draft has, those he took out, and all of them when he signs out", async () => {
  const mac = shelf(), files = new UnsentFiles("home-a", mac.on)
  const [a, b, c] = [await files.add(png()), await files.add(png()), await files.add(png())]
  files.drop([a.id])
  expect([...mac.kept.keys()]).toEqual([b.id, c.id])
  new UnsentFiles("home-a", mac.on).begin([c.id])
  expect([...mac.kept.keys()]).toEqual([c.id])
  const after = files.forget()
  expect(mac.kept.size).toBe(0)
  expect([await files.read(c.id), await after.read(c.id)]).toEqual([undefined, undefined])
})

it("keeps nothing on this Mac before it knows whose it is, and what he added until then once it does", async () => {
  const mac = shelf(), files = new UnsentFiles(null, mac.on), a = await files.add(png())
  expect(mac.kept.size).toBe(0)
  files.keep("home-a")
  await expect.poll(() => mac.kept.get(a.id)?.key).toBe("home-a")
})

it("still has them while the page is open when this Mac has no room", async () => {
  const files = new UnsentFiles("home-a", { ...shelf().on, put: () => Promise.reject(new Error("QuotaExceededError")) })
  const a = await files.add(png())
  expect((await files.read(a.id))?.size).toBe(12)
})

it("names what it can't add, and says what a file really is", async () => {
  const files = new UnsentFiles("home-a", shelf().on)
  await expect(files.add(new File([], "empty.txt"))).rejects.toThrow("empty.txt is empty.")
  await expect(files.add(new File([new Uint8Array(26 * 1024 * 1024)], "film.mov", { type: "video/quicktime" }))).rejects.toThrow("film.mov is too big. A file can be up to 25 MB.")
  expect(await files.add(new File(["not a picture"], "fake.png", { type: "image/png" }))).toMatchObject({ type: "application/octet-stream", text: true })
  expect(await files.add(new File([png()], "a/b\n.bin", { type: "" }))).toMatchObject({ type: "image/png", name: "a-b-.bin" })
})
