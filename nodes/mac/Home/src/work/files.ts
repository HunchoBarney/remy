import type { Coder, Work } from "./model"

/** What it is called and how big it is. `text`: it is plain text. */
export interface FileInfo { id: string; name: string; type: string; size: number; text?: true }

const MB = 1024 * 1024
/** The most of each, as in the brain (brain/src/core/files.ts). */
export const MAX_FILES = 10
const MAX_PICTURE = 10 * MB, MAX_FILE = 25 * MB, MAX_READ_TEXT = 200 * 1024
/** One part, as bytes. Every part but the last divides by 3, so joined parts are still base64. */
export const PART = 480 * 1024

/** One of the four kinds every agent can see. */
export const isPicture = (type: string) => /^image\/(?:png|jpeg|gif|webp)$/.test(type)
export const sized = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0).replace(/\.0$/, "")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
export const count = (files: readonly unknown[]) => `${files.length} ${files.length === 1 ? "file" : "files"}`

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

/** Whether Remy and the bots that need no computer can open it. */
const reads = ({ type, size, text }: FileInfo) => isPicture(type) || (Boolean(text) && size <= MAX_READ_TEXT)
const cantYet = (coder: Coder) => `${coder.name} can’t take files yet. Update Remy there first.`
/** Why whoever gets these can't take them. `coder` is the computer it works on, if it needs one. */
export function unfit(files: readonly FileInfo[], coder?: Coder): string | undefined {
  if (!files.length) return undefined
  if (files.length > MAX_FILES) return `One message takes up to ${MAX_FILES} files.`
  if (coder) return coder.files ? undefined : cantYet(coder)
  const no = files.find((file) => !reads(file))
  return no && `Remy can’t open ${no.name} by itself. It reads pictures and text up to ${sized(MAX_READ_TEXT)}. An agent on a computer can take any file.`
}
/** The same for a goal, whose tasks can go to any of his computers. */
export function unfitGoal(files: readonly FileInfo[], work: Work): string | undefined {
  if (files.length > MAX_FILES) return unfit(files)
  return files.length && work.coders.length && !work.coders.some((c) => c.files) ? work.coders.length === 1 ? cantYet(work.coders[0]) : "None of your computers can take files yet. Update Remy on them first." : undefined
}

export function toBase64(bytes: Uint8Array) {
  let text = ""
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(text)
}
export const fromBase64 = (data: string) => Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0))
