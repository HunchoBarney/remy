import type { CalEvent, Confirm, FeedItem, Run, Suggestion, Task } from "./types"

const MIN = 60_000
const HOUR = 60 * MIN
const names = ["Aleksandra Wiśniewska-Kowalczyk", "Jo", "bartholomew.fitzgerald@northwind-industries-holdings.example.com", "محمد عبد الرحمن", "Nguyễn Thị Phương Thảo", "🦊 Fox Team", "Hubert Blaine Wolfeschlegelsteinhausenbergerdorff Sr."]
const subject = "Re: Re: Fwd: INV-2026-000184736-northwind-industries-holdings-quarterly-reconciliation-final-v12-SIGNED.pdf"
const long = "Can you look at the onboarding copy before 4? I left comments on every screen, mostly the permissions step, the Gmail connect step, the scan progress and the first Home, and Legal wants the final wording by Wednesday at the latest."

interface Worst { feed: FeedItem[]; suggestions: Suggestion[]; confirms: Confirm[]; runs: Run[]; tasks: Task[]; events: CalEvent[]; calendars: { id: string }[]; lists: { id: string }[] }

/** break-ui: Home's realistic worst case. Fifty items for you, a dozen offers, three yeses at once, long and unbreakable names, every task due today and a crowded day. */
export function worstCase<T extends Worst>(data: T, now: number): T {
  const day = new Date(now); day.setHours(0, 0, 0, 0)
  const at = (h: number, m = 0) => day.getTime() + h * HOUR + m * MIN
  const kinds: FeedItem["kind"][] = ["reply", "mention", "review", "assigned", "reply", "mention"]
  const feed: FeedItem[] = Array.from({ length: 50 }, (_, i) => {
    const app = i % 3 === 0 ? "gmail" : i % 3 === 1 ? "slack" : "github"
    const kind = kinds[i % kinds.length]
    return {
      id: `worst-${i}`,
      app: kind === "review" ? "github" : app === "github" ? "gmail" : app,
      kind,
      from: { name: names[i % names.length], handle: app === "slack" ? "#northwind-industries-holdings-quarterly-planning-and-reconciliation" : undefined },
      title: i % 4 === 0 ? subject : i % 4 === 1 ? long : i % 4 === 2 ? "Hi" : `Item ${i + 1}: ${long}`,
      snippet: i % 2 ? long : subject,
      at: now - (i + 1) * 17 * MIN,
      rank: i,
      draft: i < 4 ? long : undefined,
      bundle: i >= 44,
      url: "https://mail.google.com",
    }
  })
  const confirms: Confirm[] = [
    { id: "c-worst-1", prompt: `Send ${names[0]}: “${long}”`, app: "Mail", kind: "send", expires_at: now + 4 * MIN },
    { id: "c-worst-2", prompt: `Delete 1,284 emails from ${names[2]}?`, app: "Gmail", kind: "delete", expires_at: now + 50_000 },
    { id: "c-worst-3", prompt: "Pay $12,480.00 to Northwind Industries Holdings for INV-2026-000184736?", app: "Safari", kind: "pay", expires_at: now + 9 * MIN },
  ]
  const suggestions: Suggestion[] = Array.from({ length: 12 }, (_, i) => ({
    id: `s-worst-${i}`,
    kind: (["follow_up", "offer", "nudge"] as const)[i % 3],
    title: i % 2 ? subject : `Draft a reply to ${names[i % names.length]} about the reconciliation before the board meeting on Friday`,
    detail: long,
    at: now - i * 7 * MIN,
    offer: { label: i % 2 ? "Draft it" : "Send the signed copy", request: "Draft it" },
    source: [{ from: { name: names[(i + 2) % names.length] }, at: now - (i + 1) * 9 * MIN, app: i % 2 ? "gmail" : "slack", where: subject, text: long, url: "https://mail.google.com" }],
  }))
  const runs: Run[] = [
    { id: "run-worst-stuck", title: `Book a table for six at ${names[0]}'s favourite place, 7:30 pm`, label: "Table", slot: 0, app: "Safari", device: "MacBook Pro", step: "Signing in", state: "running", started_at: now - 4 * MIN, stuck: "Stuck on the OpenTable sign-in page for 2 min: it wants a code sent to the phone number ending in 0142" },
    { id: "run-worst-long", title: subject, label: "Invoice", slot: 1, app: "Microsoft Excel", device: "MacBook Pro", step: `Reconciling row 18,442 of 21,006 against ${subject}`, state: "running", progress: 0.88, started_at: now - 95 * MIN },
    { id: "run-worst-wait", title: "Ask before paying", label: "Pay", slot: 2, app: "Safari", device: "MacBook Pro", step: "Waiting for your yes before paying $12,480.00", state: "waiting", started_at: now - 2 * MIN },
    { id: "run-worst-done", title: `Tidy ${subject}`, label: "Tidy", slot: 3, app: "Finder", device: "MacBook Pro", step: "Done", state: "done", progress: 1, started_at: now - 9 * MIN, changes: [
      ...Array.from({ length: 9 }, (_, i) => ({ app: "Finder", text: `Moved ${subject} to Archive ${i + 1}`, activity: `a-worst-${i}` })),
      { app: "Finder", text: "Moved 1 file to Trash", activity: "a-worst-dup-1" },
      { app: "Finder", text: "Moved 1 file to Trash", activity: "a-worst-dup-2" },
    ] },
  ]
  const list = data.lists[0]?.id ?? "remy"
  const tasks: Task[] = Array.from({ length: 14 }, (_, i) => ({ id: `t-worst-${i}`, list, title: i % 2 ? subject : `${names[i % names.length]}: ${long}`, due: i === 0 ? at(0) : at(8 + i, 15), due_all_day: i === 0, done: i === 13 }))
  const cal = data.calendars[0]?.id ?? "remy"
  const events: CalEvent[] = [
    ...Array.from({ length: 5 }, (_, i) => ({ id: `e-worst-clash-${i}`, calendar: cal, title: `${names[i % names.length]} · ${subject}`, start: at(10), end: at(11, 30), place: "Northwind Industries Holdings HQ, Room 4B (the big one)" })),
    { id: "e-worst-early", calendar: cal, title: "Flight to JFK (UA 1542)", start: at(5, 10), end: at(6, 40) },
    { id: "e-worst-late", calendar: cal, title: "Late call with the Sydney office", start: at(23, 15), end: at(23, 55) },
    { id: "e-worst-short", calendar: cal, title: "5-minute check-in", start: at(14), end: at(14, 5) },
    ...Array.from({ length: 4 }, (_, i) => ({ id: `e-worst-allday-${i}`, calendar: cal, title: i ? `Out of office: ${names[i]}` : subject, start: at(0), end: at(24), all_day: true })),
  ]
  return { ...data, feed, confirms, suggestions, runs, tasks: [...data.tasks, ...tasks], events: [...data.events, ...events] }
}
