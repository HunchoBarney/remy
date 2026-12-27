import type { UnsentFiles } from "@/bridge/unsent-files"
import type { CoreCommand, CoreInbound } from "../../../../../brain/src/core-contract"
import { fromBase64, isPicture, PART, toBase64, type FileInfo } from "./files"
import { reading, Refused, UNSURE } from "./refused"

type Put = Extract<CoreCommand, { op: "file.put" }>
type Fetch = Omit<Extract<CoreInbound, { type: "core.fetch"; file: string }>, "id">

/** Between two parts, so a big file never uses up what this Mac may ask in a minute. */
const BETWEEN_MS = 110
/** The most of what is in his sent files that this window keeps at hand, as bytes. */
const MAX_NEAR = 64 * 1024 * 1024

/** Takes what is in his files to Remy part by part, and reads it back. */
export class Carrier {
  /** What was sent or looked at last, the newest at the end. */
  private near = new Map<string, Blob>()
  private reads = new Map<string, Promise<Blob>>()
  private last: Promise<unknown> = Promise.resolve()
  private generation = 0

  private check(generation: number) {
    if (generation !== this.generation) throw new Refused("That was for another home.", "unsent")
  }

  constructor(private unsent: () => UnsentFiles, private put: (part: Put) => Promise<{ next?: number }>, private fetch: (what: Fetch) => Promise<{ data?: string; next?: number }>) {}

  /** Before the message that has them. When this fails, nothing was sent, and going on later starts where it stopped. */
  async send(files: readonly FileInfo[] = []) {
    const unsent = this.unsent(), generation = this.generation
    for (const { id, name, type, size } of files) {
      const blob = await unsent.read(id)
      this.check(generation)
      if (!blob) throw new Refused(`${name} isn’t on this Mac any more. Add it again.`, "unsent")
      for (let at = 0; at < size;) {
        const data = toBase64(new Uint8Array(await blob.slice(at, at + PART).arrayBuffer()))
        this.check(generation)
        const [{ next = 0 }] = await Promise.all([this.put({ op: "file.put", file: id, name, type, size, at, data }), size > PART && new Promise((done) => setTimeout(done, BETWEEN_MS))]).catch((error) => {
          if (error instanceof Refused && error.code && error.code !== "unsent") throw error
          throw new Refused(error instanceof Refused && error.message !== UNSURE ? error.message : `${name} didn’t get through, so nothing was sent. Try again.`, "unsent")
        })
        this.check(generation)
        if (next === at) throw new Refused(`${name} didn’t get through, so nothing was sent. Try again.`, "unsent")
        unsent.going(id, at = next)
      }
      this.keep(id, blob)
    }
  }

  /** What is in one he sent. One at a time, so a conversation full of pictures doesn't hold up his next message. */
  read({ id, type }: Pick<FileInfo, "id" | "type">): Promise<Blob> {
    const near = this.near.get(id)
    if (near) { this.keep(id, near); return Promise.resolve(near) }
    let read = this.reads.get(id)
    if (!read) {
      const generation = this.generation
      read = this.last.then(() => reading(async () => {
        const parts: Uint8Array<ArrayBuffer>[] = []
        for (let offset: number | undefined = 0; offset !== undefined;) {
          this.check(generation)
          const part = await this.fetch({ type: "core.fetch", file: id, ...(offset && { offset }) })
          this.check(generation)
          parts.push(fromBase64(part.data ?? ""))
          offset = part.next
        }
        const blob = new Blob(parts, { type: isPicture(type) ? type : "application/octet-stream" })
        this.keep(id, blob)
        return blob
      })).finally(() => { if (this.reads.get(id) === read) this.reads.delete(id) })
      this.reads.set(id, read)
      this.last = read.catch(() => undefined)
    }
    return read
  }

  private keep(id: string, blob: Blob) {
    this.near.delete(id)
    this.near.set(id, blob)
    let all = [...this.near.values()].reduce((sum, { size }) => sum + size, 0)
    for (const [old, { size }] of this.near) if (all > MAX_NEAR && old !== id) (this.near.delete(old), all -= size)
  }

  forget(id?: string) {
    if (id) return void this.near.delete(id)
    this.generation++
    this.near.clear()
    this.reads.clear()
    this.last = Promise.resolve()
  }
}
