import { isPicture, sized, type FileInfo } from "@/work/files"

const MB = 1024 * 1024
/** The most of each, as in the brain (brain/src/core/files.ts). */
const MAX_PICTURE = 10 * MB, MAX_FILE = 25 * MB

/** What the first bytes say it is, whatever it is called. */
export function pictureIn(bytes: Uint8Array): string | undefined {
  const text = String.fromCharCode(...bytes.subarray(0, 12))
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png"
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg"
  if (/^GIF8[79]a/.test(text)) return "image/gif"
  return /^RIFF[^]{4}WEBP/.test(text) ? "image/webp" : undefined
}
export function isText(bytes: Uint8Array) {
  if (bytes.includes(0)) return false
  try { return Boolean(new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true })) } catch { return false }
}

/** Why this one can't be added at all. */
export const tooBig = ({ name, type, size }: Pick<FileInfo, "name" | "type" | "size">) => {
  const most = isPicture(type) ? MAX_PICTURE : MAX_FILE
  return size > most ? `${name} is too big. ${isPicture(type) ? "A picture" : "A file"} can be up to ${sized(most)}.` : undefined
}

/** The other pictures this Mac can open, as one every agent can see. */
async function seen(file: File): Promise<File> {
  if (!/^image\/(?:hei[cf]|tiff|bmp|avif)$/.test(file.type) && !/\.(?:hei[cf]|tiff?|bmp|avif)$/i.test(file.name)) return file
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    canvas.getContext("2d")!.drawImage(image, 0, 0)
    const made = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9))
    return made ? new File([made], file.name.replace(/\.\w+$/, "") + ".jpg", { type: made.type }) : file
  } catch { return file } finally { URL.revokeObjectURL(url) }
}

/** A copy of what he adds, and what it is. Rejects with why it can't be added. The page loads this file with the first one he adds. */
export async function take(given: File): Promise<{ info: FileInfo; data: ArrayBuffer }> {
  const file = await seen(given), name = file.name.replace(/[/\\\p{Cc}]/gu, "-").trim().slice(-200) || "File"
  const early = tooBig({ name, type: "", size: file.size })
  if (early) throw new Error(early)
  let data: ArrayBuffer
  try { data = await file.arrayBuffer() } catch { throw new Error(`Couldn’t read ${name}. A folder can’t be added.`) }
  if (!data.byteLength) throw new Error(`${name} is empty.`)
  const bytes = new Uint8Array(data), picture = pictureIn(bytes), said = file.type.split(";")[0]
  const type = picture ?? (/^[\w.+-]+\/[\w.+-]+$/.test(said) && !isPicture(said) ? said.slice(0, 100) : "application/octet-stream")
  const info: FileInfo = { id: "fil_" + crypto.randomUUID(), name, type, size: data.byteLength, ...(!picture && isText(bytes) && { text: true as const }) }
  const why = tooBig(info)
  if (why) throw new Error(why)
  return { info, data }
}
