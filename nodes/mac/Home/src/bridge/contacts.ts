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
  private refreshing = new Set<string>()
  private retiredMail = new Set<string>()
  private kept = new Map<string, Set<string>>()
  private active?: Set<string>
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
    this.refreshing = new Set(this.changedApps)
  }

  inventory(previous: ConnectedApp[], next: ConnectedApp[] | undefined, removed?: { slug: string; mailKey?: string; keep?: string[] }) {
    const retire = (slug: string) => {
      this.changedApps.add(slug)
      this.refreshing.delete(slug)
      this.kept.delete(slug)
    }
    if (removed?.mailKey) this.retiredMail.add(`${removed.slug}:${removed.mailKey}`)
    else if (removed?.keep) {
      const earlier = this.changedApps.has(removed.slug) ? this.kept.get(removed.slug) ?? new Set() : undefined
      retire(removed.slug)
      this.kept.set(removed.slug, new Set(removed.keep.filter(key => !earlier || earlier.has(key))))
    } else if (removed) {
      retire(removed.slug)
      this.active?.delete(removed.slug)
    }
    if (next) this.active = new Set(next.filter(app => app.status === "connected").map(app => app.slug))
    for (const app of previous) {
      if (!next || app.status !== "connected" || (removed?.mailKey && removed.slug === app.slug)) continue
      if (!next.some(a => a.slug === app.slug && a.status === "connected" && (a.accounts && app.accounts ? true : a.account === app.account))) retire(app.slug)
    }
    if (this.state.work) this.set({ work: this.state.work.filter(row => this.visible(row.id, row.app)) })
  }

  private visible(id: string, app: string) {
    const mailKey = id.split(":", 2)[1]
    return (!this.changedApps.has(app) || this.kept.get(app)?.has(mailKey) === true) && (!this.active || this.active.has(app)) && !this.retiredMail.has(`${app}:${mailKey}`)
  }

  mailVisible(id: string) {
    const scope = /(?:^|:)((gmail|outlook):[^:]+)/.exec(id)
    return !scope || this.visible(scope[1], scope[2])
  }

  update(work?: ContactWork[]) {
    for (const slug of this.refreshing) {
      if (!this.active?.has(slug)) continue
      this.changedApps.delete(slug)
      this.kept.delete(slug)
    }
    this.refreshing.clear()
    this.set({ work: work?.filter(row => this.visible(row.id, row.app)) ?? null })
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
    this.refreshing.clear()
    this.retiredMail.clear()
    this.kept.clear()
    this.active = undefined
    this.request = undefined
    clearTimeout(this.timer)
    this.state = empty
    this.listeners.forEach(listener => listener())
  }
}
