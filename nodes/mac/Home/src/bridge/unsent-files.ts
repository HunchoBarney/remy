import { isPicture, isText, pictureIn, tooBig, type FileInfo } from "@/work/files"

/** Where what is in his unsent files is kept between opens. */
export interface Shelf {
  put(id: string, kept: Kept): Promise<void>
  get(id: string): Promise<Kept | undefined>
  drop(ids: string[]): Promise<void>
  /** Drops all but these. */
  only(ids: ReadonlySet<string>, key: string | null): Promise<void>
}
interface Kept { key: string; type: string; data: ArrayBuffer }

const STORE = "files"
let opened: Promise<IDBDatabase> | undefined
/** One connection for the page, so everything is done in the order it was asked for. */
const open = () => opened ??= new Promise<IDBDatabase>((done, fail) => {
  const asked = indexedDB.open("remy.unsent", 1)
  asked.onupgradeneeded = () => { asked.result.createObjectStore(STORE) }
  asked.onerror = () => fail(asked.error)
  asked.onsuccess = () => {
    const db = asked.result
    db.onversionchange = db.onclose = () => { db.close(); opened = undefined }
    done(db)
  }
}).catch((error) => { opened = undefined; throw error })

async function on<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open()
  return new Promise((done, fail) => {
    const all = db.transaction(STORE, mode), asked = work(all.objectStore(STORE))
    all.oncomplete = () => done(asked?.result)
    all.onerror = all.onabort = () => fail(all.error)
  })
}
const onThisMac: Shelf = {
  put: async (id, kept) => { await on("readwrite", (store) => store.put(kept, id)) },
  get: (id) => on<Kept>("readonly", (store) => store.get(id)),
  drop: async (ids) => { await on("readwrite", (store) => { for (const id of ids) store.delete(id) }) },
  only: async (ids, key) => {
    await on("readwrite", (store) => {
      const each = store.openCursor()
      each.onsuccess = () => {
        const at = each.result
        if (!at) return
        if (!ids.has(String(at.key)) || (at.value as Kept).key !== key) at.delete()
        at.continue()
      }
    })
  },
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

/**
 * What is in the pictures and files he added and hasn't sent, by the id his draft has. Like his words (words.ts) they are there again after the
 * window closes, under the signed-in home's key only, and nothing here leaves this Mac until he sends the message.
 */
export class UnsentFiles {
  private held = new Map<string, Blob>()
  private sent = new Map<string, number>()
  private listeners = new Set<() => void>()

  constructor(private key: string | null = null, private shelf: Shelf = onThisMac) {}

  /** Those of drafts that are gone are let go. Called once the page knows what `used` is, before he adds any. */
  begin(used: Iterable<string>) { void this.shelf.only(new Set(used), this.key).catch(() => undefined) }

  /** He signed in while the page was open: what he added before the key came is kept too. */
  keep(key: string) {
    if (key === this.key) return
    if (this.key) this.held.clear()
    this.key = key
    for (const [id, blob] of this.held) void this.store(id, blob)
  }

  /** Takes a copy of it, so what he does to the file afterwards changes nothing. Rejects with why it can't be added. */
  async add(given: File): Promise<FileInfo> {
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
    const blob = new Blob([data], { type })
    this.held.set(info.id, blob)
    await this.store(info.id, blob)
    return info
  }

  private async store(id: string, blob: Blob) {
    const { key } = this
    if (!key) return
    // With no room left it lasts as long as the page.
    try {
      const data = await blob.arrayBuffer()
      if (key === this.key && this.held.has(id)) await this.shelf.put(id, { key, type: blob.type, data })
    } catch { /* It stays in memory. */ }
  }

  async read(id: string): Promise<Blob | undefined> {
    const here = this.held.get(id), { key } = this
    if (here || !key) return here
    const kept = await this.shelf.get(id).catch(() => undefined)
    if (!kept || kept.key !== key || key !== this.key) return undefined
    const blob = this.held.get(id) ?? new Blob([kept.data], { type: kept.type })
    this.held.set(id, blob)
    return blob
  }

  /** He took them out again, or they were sent. */
  drop(ids: string[]) {
    if (!ids.length) return
    for (const id of ids) (this.held.delete(id), this.sent.delete(id))
    void this.shelf.drop(ids).catch(() => undefined)
    this.tell()
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private tell() { this.listeners.forEach((listener) => listener()) }
  /** How many bytes of it are with Remy. */
  went = (id: string) => this.sent.get(id) ?? 0
  going(id: string, bytes: number) { this.sent.set(id, bytes); this.tell() }

  /** Signed out, or another home: none of his files stay on this Mac. */
  forget() {
    this.key = null
    this.held.clear()
    this.sent.clear()
    this.begin([])
    return new UnsentFiles(null, this.shelf)
  }
}
