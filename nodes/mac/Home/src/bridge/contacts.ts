import type { ConnectedApp, ContactWork, MacContact, NodeIn, NodeOut } from "./types"

interface Directory {
  work?: ContactWork[] | null
  mac: MacContact[]
  status: "off" | "reading" | "ready" | "denied" | "unavailable"
  pinned: string[]
  focus?: { id: string; revision: number }
}

const empty: Directory = { mac: [], status: "off", pinned: [] }

export class ContactDirectory {
  private state = empty
  private listeners = new Set<() => void>()
  private request?: string
  private changedApps = new Set<string>()
  private sequence = 0
  private timer?: ReturnType<typeof setTimeout>
  private send: (message: Extract<NodeOut, { type: "contacts.mac" }>) => void

  constructor(send: ContactDirectory["send"]) {
    this.send = send
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = () => this.state

  private set(change: Partial<Directory>) {
    this.state = { ...this.state, ...change }
    this.listeners.forEach(listener => listener())
  }

  beginFeed() {
    this.changedApps.clear()
  }

  inventory(previous: ConnectedApp[], next: ConnectedApp[]) {
    for (const app of previous) {
      if (app.status === "connected" && !next.some(a => a.slug === app.slug && a.status === "connected" && a.account === app.account)) {
        this.changedApps.add(app.slug)
      }
    }
    if (this.state.work) this.update(this.state.work, next)
  }

  update(work?: ContactWork[], apps?: ConnectedApp[]) {
    const active = apps && new Set(apps.filter(app => app.status === "connected").map(app => app.slug))
    this.set({ work: work?.filter(row => !this.changedApps.has(row.app) && (!active || active.has(row.app))) ?? null })
  }

  select(id: string) {
    this.set({ focus: { id, revision: (this.state.focus?.revision ?? 0) + 1 } })
  }

  pin(id: string) {
    const pinned = this.state.pinned
    this.set({ pinned: pinned.includes(id) ? pinned.filter(key => key !== id) : [...pinned, id] })
  }

  readMac() {
    if (this.request) return
    const id = `contacts-${Date.now()}-${++this.sequence}`
    this.request = id
    const requestAccess = this.state.status !== "ready"
    this.set({ status: "reading" })
    this.timer = setTimeout(() => this.receive({ type: "contacts.mac", status: "unavailable", id }), 60_000)
    this.send({ type: "contacts.mac", id, requestAccess })
  }

  receive(message: Extract<NodeIn, { type: "contacts.mac" | "contacts.revoked" }>) {
    if (message.type === "contacts.mac" && message.id !== this.request) return
    this.request = undefined
    clearTimeout(this.timer)
    const status = message.type === "contacts.revoked" ? "denied" : message.status
    this.set({ status, mac: "entries" in message && status === "ready" ? message.entries : [] })
  }

  clear() {
    this.changedApps.clear()
    this.request = undefined
    clearTimeout(this.timer)
    this.state = empty
    this.listeners.forEach(listener => listener())
  }
}
