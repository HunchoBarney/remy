import { clock } from "@/lib/clock"
import type { Bridge, Did, Inbound } from "./types"

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const PAGE = 8

function rows(now: number): Did[] {
  return [
    { id: "did-9", at: now - 12 * MIN, agent: "writer", name: "Writer", text: "Writer finished its run", item: { kind: "agent", id: "writer", title: "Writer" }, why: "It runs every day at 9:00 AM.", state: "done" },
    { id: "did-8", at: now - 40 * MIN, agent: "remy", app: "gmail", text: "Drafted a reply to Mike Alvarez", about: "Kitchen quote, final numbers?", item: { kind: "mail", title: "Kitchen quote, final numbers?", url: "https://mail.google.com" }, why: "Mike Alvarez is waiting for an answer. Nothing was sent.", state: "done" },
    { id: "did-7", at: now - 75 * MIN, agent: "remy", app: "slack", text: "Tried to send your reply to Priya Raman, but couldn't confirm it", about: "Design review moved?", item: { kind: "message", title: "Design review moved?", url: "https://slack.com" }, why: "You pressed Send, but Slack didn't say whether it went out.", state: "unconfirmed" },
    { id: "did-6", at: now - 2 * HOUR, agent: "remy", app: "googlecalendar", text: "Added “Dentist” to your calendar for Fri 9:00 am", item: { kind: "event", title: "Dentist", url: "https://calendar.google.com" }, why: "You asked: “Add dentist on Friday at 9”", state: "done", undo: true },
    { id: "did-5", at: now - 3 * HOUR, agent: "remy", app: "gmail", text: "Sent your reply to Dana Wu", about: "Lease renewal", item: { kind: "mail", title: "Lease renewal", url: "https://mail.google.com" }, why: "You pressed Send.", state: "done" },
    { id: "did-4", at: now - DAY, agent: "remy", app: "linear", text: "Created the issue “Fix the login loop” in Linear", item: { kind: "issue", title: "Fix the login loop", url: "https://linear.app" }, why: "You said yes.", state: "done" },
    { id: "did-3", at: now - DAY - HOUR, agent: "remy", app: "todoist", text: "Added “Buy stamps” to Errands", item: { kind: "task", title: "Buy stamps" }, why: "You did this in Remy.", state: "done", undone: true },
    { id: "did-2", at: now - DAY - 2 * HOUR, agent: "remy", app: "gmail", text: "Read 214 emails in Gmail and found 3 things for you", why: "You connected Gmail, so Remy read its last 30 days.", state: "done" },
    { id: "did-1", at: now - DAY - 2 * HOUR - MIN, agent: "remy", app: "gmail", text: "Connected Gmail", why: "You signed in.", state: "done" },
    { id: "did-0", at: now - 2 * DAY, agent: "remy", app: "Reminders", text: "Couldn't add the reminder “Call the bank”", item: { kind: "task", title: "Call the bank" }, why: "You asked: “Remind me to ring the bank”", state: "failed" },
  ]
}

/** The brain's record of what Remy did, over a bridge that keeps none. */
export function withDidFixtures(bridge: Bridge, empty = false): Bridge {
  let kept = empty ? [] : rows(clock())
  const listeners = new Set<(message: Inbound) => void>()
  const emit = (message: Inbound) => setTimeout(() => listeners.forEach((listener) => listener(message)), 80)
  return {
    send: (message) => {
      if (message.type === "did.get") {
        const found = kept.filter((row) => row.at < (message.before ?? Infinity) && (!message.agent || row.agent === message.agent))
        return void emit({ type: "did", id: message.id, items: found.slice(0, PAGE), more: found.length > PAGE })
      }
      if (message.type === "activity.undo" && message.activities.every((id) => kept.some((row) => row.id === id && row.undo))) {
        const undone = kept.filter((row) => message.activities.includes(row.id)).map(({ undo: _, ...row }): Did => ({ ...row, undone: true }))
        kept = kept.map((row) => undone.find(({ id }) => id === row.id) ?? row)
        emit({ type: "undone", id: message.id, undone: message.activities, failed: [] })
        return void emit({ type: "did", items: undone })
      }
      bridge.send(message)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      const stop = bridge.subscribe((message) => listener(message.type === "features" ? { ...message, types: [...message.types, "did.get"] } : message))
      return () => { listeners.delete(listener); stop() }
    },
  }
}
