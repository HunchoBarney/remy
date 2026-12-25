/** What it is called and how big it is. `text`: it is plain text. */
export interface FileInfo { id: string; name: string; type: string; size: number; text?: true }

const MB = 1024 * 1024
/** The most in one message, as in the brain (brain/src/core/files.ts). */
export const MAX_FILES = 10
/** One part, as bytes. Every part but the last divides by 3, so joined parts are still base64. */
export const PART = 480 * 1024

/** One of the four kinds every agent can see. */
export const isPicture = (type: string) => /^image\/(?:png|jpeg|gif|webp)$/.test(type)
export const sized = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0).replace(/\.0$/, "")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
export const count = (files: readonly unknown[]) => `${files.length} ${files.length === 1 ? "file" : "files"}`

export function toBase64(bytes: Uint8Array) {
  let text = ""
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(text)
}
export const fromBase64 = (data: string) => Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0))
