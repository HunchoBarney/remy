import { clock, setNow } from "@/lib/clock"
import type { ConnectedApp, Confirm, FeedItem, Message } from "./types"
import scene from "./mock-needs.json"

/**
 * The preview's Needs you scene (?needs=1): every kind of item the brain sends, realistic and worst case, as the brain's own
 * rules wrote them (brain/scripts/needs-fixtures.ts over brain/test/fixtures/needs-you.ts), plus each kind of yes it asks for.
 * Synthetic people and mail only.
 */
const MIN = 60_000

type Shown = Omit<FeedItem, "at" | "due_at" | "sent_at"> & { at: number; due_at?: number; sent_at?: number }

/** Swaps in the scene and pins the clock to the moment the brain wrote it, so "due Mon" and the dates agree. */
export function needsScene<T extends { feed: FeedItem[]; confirms: Confirm[]; apps: ConnectedApp[] }>(data: T): T {
  setNow(scene.now)
  return { ...data, feed: needsFeed(clock()), confirms: needsConfirms(clock()), apps: needsApps(data.apps) }
}

function needsFeed(now: number): FeedItem[] {
  return (scene.items as Shown[]).map((item) => ({
    ...item, at: now + item.at,
    ...(item.due_at !== undefined ? { due_at: now + item.due_at } : {}),
    ...(item.sent_at !== undefined ? { sent_at: now + item.sent_at } : {}),
  }))
}

function needsConfirms(now: number): Confirm[] {
  return [
    { id: "c-needs-send", prompt: "Send Alex Chen: “3 pm Friday works. Book the big room and I'll be there.”", app: "Gmail", kind: "send", expires_at: now + 4 * MIN },
    { id: "c-needs-delete", prompt: "Delete 1,284 emails from Northwind Industries Holdings Quarterly Reconciliation Notifications older than 2023?", app: "Gmail", kind: "delete", expires_at: now + 50_000 },
    { id: "c-needs-pay", prompt: "Pay $480.00 to Ruiz Plumbing for invoice #2291?", app: "Safari", kind: "pay", expires_at: now + 9 * MIN },
    { id: "c-needs-other", prompt: "Allow the PC to open Spotify and play Focus?", kind: "other", expires_at: now + 3 * MIN },
  ]
}

const needsApps = (apps: ConnectedApp[]): ConnectedApp[] => [...apps, { slug: "outlook", name: "Outlook", logo: "https://logos.composio.dev/api/outlook", account: "karan@contoso.example", status: "connected" }]

/** The item's thread for feed.detail: its message as written, from its sender or, for his own, from him. */
export function needsDetail(item: FeedItem): Pick<FeedItem, "thread"> | undefined {
  const text = (scene.bodies as Record<string, string>)[item.id]
  if (!text) return undefined
  const mine = item.kind === "waiting" || item.kind === "promised"
  const from: Message["from"] = mine ? { name: "You", you: true } : { name: item.from?.name ?? item.app, ...(item.from?.handle?.includes("@") ? { email: item.from.handle } : {}) }
  return { thread: [{ from, at: item.sent_at ?? item.at, text: mine ? text.replace(/^You:\s*“?|”$/g, "") : text, app: item.app, where: item.title }] }
}
