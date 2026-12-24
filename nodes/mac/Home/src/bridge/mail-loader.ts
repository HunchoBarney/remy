import { MAIL_CAPABILITY } from "../../../../../brain/src/mail-contract"
import type { MailFileOut, MailRequest } from "@/lib/mail"
import type { RemyState } from "./client"
import type { MailDesk } from "./mail"
import type { Inbound } from "./types"
import type { Words } from "./words"

type Send = (message: MailRequest | MailFileOut) => void

/** Keeps Mail's store out of Home's first load. It's fetched once the brain offers Mail and Home is idle, or with whatever needs it sooner. */
export class MailLoader {
  desk?: MailDesk
  private home?: RemyState
  private cleared = false
  private loading?: Promise<MailDesk>
  private listeners = new Set<() => void>()

  constructor(private send: Send, private words?: () => Words) {}

  /** Says when the store arrives. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  start = (Desk: new (send: Send, words?: () => Words) => MailDesk) => {
    if (this.desk) return this.desk
    const desk = this.desk = new Desk(this.send, this.words)
    if (this.cleared) desk.clear()
    if (this.home) desk.sync(this.home)
    queueMicrotask(() => this.listeners.forEach((listener) => listener()))
    return desk
  }

  load = () => this.loading ??= import("./mail").then(({ MailDesk }) => this.start(MailDesk), (error) => { this.loading = undefined; throw error })

  sync(home: RemyState) {
    this.home = home
    if (this.desk) return this.desk.sync(home)
    if (this.loading || !home.features.includes(MAIL_CAPABILITY)) return
    const load = () => { this.load().catch(() => {}) }
    if (globalThis.requestIdleCallback) globalThis.requestIdleCallback(load, { timeout: 2_000 })
    else setTimeout(load, 400)
  }

  receive(message: Inbound) { return this.desk ? this.desk.receive(message) : message.type.startsWith("mail.") }
  removed(slug: string, key?: string) { this.desk?.removed(slug, key) }
  clear() { this.cleared = true; this.desk?.clear() }
  again() { this.desk?.again() }
  dispose() { this.desk?.dispose() }

  find: MailDesk["find"] = async (query, limit) => (await this.load()).find(query, limit)
}
