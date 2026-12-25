import { expect, it } from "vitest"
import { isText, pictureIn, tooBig } from "@/bridge/adding"
import { fromBase64, sized, toBase64, type FileInfo } from "./files"
import { unfit, unfitGoal } from "./unfit"
import { emptyWork, type Coder } from "./model"

const MB = 1024 * 1024
const file = (name: string, type: string, size = 1000, text?: true): FileInfo => ({ id: "fil_" + name, name, type, size, ...(text && { text }) })
const bytes = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0))
const mac: Coder = { id: "mac", name: "MacBook Pro", kind: "mac", online: true, files: true }, old: Coder = { id: "pc", name: "Gaming PC", kind: "pc", online: true }

it("goes by what is in a file, not by its name", () => {
  expect(["\x89PNG\r\n\x1a\n....", "\xff\xd8\xff\xe0", "GIF89a..", "RIFF....WEBPVP8 ", "<svg xmlns", "%PDF-1.7"].map((start) => pictureIn(bytes(start)))).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp", undefined, undefined])
  expect([bytes("Read me"), new TextEncoder().encode("Été 日本"), bytes("a\0b"), bytes("\xff\xfe")].map(isText)).toEqual([true, true, false, false])
})

it("says which file is too big, and what the most is", () => {
  expect(tooBig(file("a.png", "image/png", 10 * MB))).toBeUndefined()
  expect(tooBig(file("a.png", "image/png", 10 * MB + 1))).toBe("a.png is too big. A picture can be up to 10 MB.")
  expect(tooBig(file("a.zip", "application/zip", 25 * MB))).toBeUndefined()
  expect(tooBig(file("a.zip", "application/zip", 25 * MB + 1))).toBe("a.zip is too big. A file can be up to 25 MB.")
  expect([1, 2048, 1.5 * MB, 24.6 * MB].map(sized)).toEqual(["1 KB", "2 KB", "1.5 MB", "25 MB"])
})

it("says who can't take what he added before it is sent", () => {
  const picture = file("a.png", "image/png"), pdf = file("lease.pdf", "application/pdf"), note = file("n.md", "text/markdown", 1000, true)
  expect(unfit([picture, pdf, note], mac)).toBeUndefined()
  expect(unfit([picture], old)).toBe("Gaming PC can’t take files yet. Update Remy there first.")
  expect(unfit([], old)).toBeUndefined()
  expect(unfit([picture, note])).toBeUndefined()
  expect(unfit([picture, pdf])).toContain("Remy can’t open lease.pdf by itself")
  expect(unfit([{ ...note, size: 201 * 1024 }])).toContain("up to 200 KB")
  expect(unfit(Array.from({ length: 11 }, () => note), mac)).toBe("One message takes up to 10 files.")
  expect(unfitGoal([pdf], { ...emptyWork, coders: [old, mac] })).toBeUndefined()
  expect(unfitGoal([pdf], { ...emptyWork, coders: [old] })).toBe("Gaming PC can’t take files yet. Update Remy there first.")
})

it("brings every byte back from the letters it was sent as", () => {
  const all = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31) % 256)
  expect(fromBase64(toBase64(all))).toEqual(all)
})
