import { clock } from "@/lib/clock"
import type { Bridge, ContactWork, Inbound, MacContact } from "./types"

const book: MacContact[] = [
  { id: "priya", name: "Priya Raman", organization: "Design at Northwind", emails: ["priya@example.com"], phones: ["+1 (415) 555-0106"] },
  { id: "alex", name: "Alex Chen", organization: "Northwind", emails: ["alex@example.com"], phones: [] },
  { id: "jordan", name: "Jordan Park", organization: "", emails: [], phones: ["+1 (604) 555-0112"] },
  { id: "dana", name: "Dana Whitfield", organization: "Parkside", emails: ["dana@example.com"], phones: [] },
  { id: "sam", name: "Sam Lee", organization: "Northwind", emails: ["sam@example.com"], phones: [] },
  { id: "lena", name: "Lena Park", organization: "", emails: ["lena@example.com"], phones: [] },
]

function recent(now: number): ContactWork[] {
  const hour = 3_600_000
  return [
    { id: "review", app: "gmail", name: "Priya Raman", handle: "priya@example.com", title: "Can you review the new onboarding copy?", at: now - hour },
    { id: "friday", app: "gmail", name: "Alex Chen", handle: "alex@example.com", title: "Friday design sync", at: now - 3 * hour },
    { id: "design", app: "googlecalendar", name: "Priya Raman", handle: "priya@example.com", title: "Design review · Room 4B", at: now - 5 * hour },
    { id: "kitchen", app: "gmail", name: "Mike Alvarez", handle: "mike@example.com", title: "Kitchen quote", at: now - 8 * hour },
    { id: "docs", app: "github", name: "maya-dev", handle: "maya-dev", title: "Review homepage changes", at: now - 10 * hour },
    { id: "hand-off", app: "slack", name: "Sam Lee", handle: "@sam", title: "Handoff notes for next week", at: now - 24 * hour },
    { id: "copy", app: "gmail", name: "Priya Raman", handle: "priya@example.com", title: "Onboarding v3.pdf", at: now - 25 * hour },
  ]
}

type Scene = "default" | "empty" | "denied" | "unavailable" | "long"

export function withContactFixtures(bridge: Bridge, scene: Scene = "default"): Bridge {
  const listeners = new Set<(message: Inbound) => void>()
  return {
    send(message) {
      if (message.type !== "contacts.mac") return bridge.send(message)
      const { id } = message
      const entries = scene === "empty" ? [] : scene === "long" ? [
        { id: "long", name: "María-José Fernández de la Cruz-Sutherland", organization: "International Conference on Assistive Technologies and Accessibility", emails: ["maria-jose.fernandez-de-la-cruz-sutherland+events@example.org"], phones: ["+1 (604) 555-0145 ext. 104"] },
        { id: "short", name: "李", organization: "", emails: [], phones: [] },
        { id: "phone", name: "", organization: "", emails: [], phones: ["+1 (604) 555-0142"] },
      ] : book
      listeners.forEach(listener => listener(scene === "denied" || scene === "unavailable"
        ? { type: "contacts.mac", id, status: scene } : { type: "contacts.mac", id, status: "ready", entries }))
    },
    subscribe(listener) {
      listeners.add(listener)
      const off = bridge.subscribe(message => listener(message.type === "feed" && message.items
        ? { ...message, contacts: scene === "empty" || scene === "long" ? [] : recent(clock()) } : message))
      return () => { listeners.delete(listener); off() }
    },
  }
}
