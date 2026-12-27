import type { RemyClient } from "@/bridge/client"
import type { CalendarSource, CardMade, CardStep, Inbound, Task, TaskList, TypedCard } from "@/bridge/types"

/** How long a card's Undo stays available after its yes. */
export const UNDO_MS = 24 * 60 * 60 * 1000
const KEY = "remy.cards.applied"
const EXACT_KEY = "remy.cards.exact"

/** Whether he last chose to include amounts and email links in this account's Home; off for any other account, or when the account isn't known. */
export function loadExact(account?: string): boolean {
  if (!account) return false
  try { return localStorage.getItem(EXACT_KEY + ":" + account) === "1" } catch { return false }
}

export function saveExact(account: string | undefined, on: boolean) {
  if (!account) return
  try { localStorage.setItem(EXACT_KEY + ":" + account, on ? "1" : "0") } catch { return }
}

/** One item a card's yes made: which half made it and its activity id, so Undo removes exactly that. */
export interface MadeItem { part: "mac" | "brain"; kind: "event" | "task"; id: string; title: string; existing?: boolean; verified?: boolean; undo: boolean; removed?: boolean }
export interface AppliedStep { step: string; label: string; made: MadeItem[]; error?: string; unconfirmed?: true }
export interface Applied { suggestion: string; at: number; steps: AppliedStep[]; account?: string }

/**
 * What a yes is bound to: the Home it was given in (the Mac's settings epoch), sent with every write so the Mac refuses it
 * once that Home is gone, and checked here before each write; and where each step's progress is kept as it lands.
 */
export interface ApplyScope { account?: string; alive?: () => boolean; progress?: (applied: Applied) => void; exact?: boolean }

export type CardClient = Pick<RemyClient, "cardWrite" | "state">

/**
 * Where a card's events go (KAR-319): the Mac's default calendar, then any calendar on the Mac he can change,
 * then Google, then Outlook. Remy's own calendar is the last resort, only when none of his is writable.
 */
export function pickCalendar(calendars: CalendarSource[]): CalendarSource | undefined {
  const writable = calendars.filter((c) => c.writable)
  return writable.find((c) => c.source === "mac" && c.default) ?? writable.find((c) => c.source === "mac")
    ?? writable.find((c) => c.source === "googlecalendar") ?? writable.find((c) => c.source === "outlook") ?? writable.find((c) => c.source === "remy")
}

/** Where a card's reminders go: the Mac's default Reminders list, then any list on the Mac, then Remy's own. */
export function pickList(lists: TaskList[]): TaskList | undefined {
  const writable = lists.filter((l) => l.writable)
  return writable.find((l) => l.source === "mac" && l.default) ?? writable.find((l) => l.source === "mac") ?? writable.find((l) => l.source === "remy")
}

function destinationKey(calendar?: CalendarSource, list?: TaskList) {
  return JSON.stringify([calendar, list].map((target) => target && [target.source, target.connection_key, target.id, target.account, target.name]))
}

export function cardTargets(card: TypedCard, chosen: Set<string>, where: { calendars: CalendarSource[]; lists: TaskList[] },
  state?: Pick<RemyClient["state"], "stale" | "connection"> & Partial<Pick<RemyClient["state"], "calendar" | "tasks">>) {
  const steps = card.steps.filter((step) => chosen.has(step.id))
  const needsCalendar = steps.some((step) => step.kind === "event")
  const needsList = steps.some((step) => step.kind === "task")
  const calendar = needsCalendar ? pickCalendar(where.calendars) : undefined
  const list = needsList ? pickList(where.lists) : undefined
  const key = destinationKey(calendar, list)
  const liveCalendar = calendar && state && "calendar" in state ? pickCalendar(state.calendar?.calendars ?? []) : calendar
  const liveList = list && state && "tasks" in state ? pickList(state.tasks?.lists ?? []) : list
  const waitingFor = [
    needsCalendar && (!calendar || state?.stale?.calendar !== undefined) && "a calendar",
    needsList && (!list || state?.stale?.tasks !== undefined) && "a reminders list",
  ].filter(Boolean).join(" and ")
  const offline = state && state.connection !== "online" && [calendar, list].some((target) => target && (target.source !== "mac" || !target.id.startsWith("mac:")))
  const hold = waitingFor ? "Waiting for " + waitingFor + " Remy can add to"
    : offline ? "Wait for Remy to reconnect, then add."
    : destinationKey(liveCalendar, liveList) !== key ? "Check where these items will go, then add again." : undefined
  return { steps, calendar, list, key, hold }
}

/**
 * Open to-dos that already say the same thing for the same minute, so a second yes doesn't add a copy. With a card's
 * ref, only one carrying that ref counts, so two cards' generic "Pay a bill" for the same minute stay two to-dos.
 */
export function sameTask(tasks: Task[], title: string, due?: number, ref?: string): Task | undefined {
  const t = title.trim().toLowerCase()
  return tasks.find((task) => !task.done && task.title.trim().toLowerCase() === t && (due === undefined ? task.due === undefined : task.due !== undefined && Math.abs(task.due - due) < 60_000)
    && (!ref || Boolean(task.notes?.includes(ref))))
}

/**
 * A short opaque mark for one item, written in its notes so writers can tell this card's item from another's with the same generic title.
 * Made from the step, not the suggestion: a trip card regrouped under a newer email keeps its steps, so its items stay found.
 */
export function cardRef(key: string): string {
  let hash = 0x811c9dc5
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0
  return "Remy ref " + hash.toString(16).padStart(8, "0").slice(0, 6)
}

const withRef = (notes: string | undefined, ref?: string) => [notes, ref].filter(Boolean).join("\n") || undefined

const madeFrom = (response: Inbound | undefined): CardMade | undefined =>
  response && (response.type === "ok" || response.type === "calendar" || response.type === "tasks") ? response.made : undefined

/**
 * Runs the checked steps in order. Each add is checked by its answer; one failing step doesn't stop the rest.
 * The yes holds only for the Home it was given in: once that account changes, nothing more is written.
 */
export async function applyCard(client: CardClient, suggestion: string, card: TypedCard, chosen: Set<string>,
  where: { calendars: CalendarSource[]; lists: TaskList[]; tasks: Task[] }, now = Date.now(), scope: ApplyScope = {}): Promise<Applied> {
  const generation = client.state?.homeGeneration
  const { steps: selected, calendar, list, hold } = cardTargets(card, chosen, where, client.state)
  const steps: AppliedStep[] = []
  const applied: Applied = { suggestion, at: now, steps, ...(scope.account ? { account: scope.account } : {}) }
  const current = () => client.state?.homeGeneration === generation
  type CardAdd = Extract<Parameters<CardClient["cardWrite"]>[0], { type: "calendar.create" | "tasks.create" }>
  const write = async (message: CardAdd, key: string) => {
    const frame = { ...message, dedupe: true as const, key: suggestion + ":" + now + ":" + key, ...(scope.account ? { epoch: scope.account } : {}) }
    return client.cardWrite(frame)
  }
  const unsure = "No answer yet. Check before adding it again."
  const generic = (item: { exact?: object }) => Boolean(item.exact) && !scope.exact
  const detail = <T extends { exact?: object }>(item: T) => sent(item, Boolean(scope.exact))
  const gone = (done: AppliedStep) => {
    if (current() && (!scope.alive || scope.alive())) return false
    done.error = "Stopped: your Remy account changed."
    return true
  }
  if (hold) {
    for (const step of selected) {
      const error = step.kind === "event" && !calendar ? "No calendar Remy can add to."
        : step.kind === "task" && !list ? "No reminders list Remy can add to." : hold
      steps.push({ step: step.id, label: step.label, made: [], error })
    }
    return applied
  }
  for (const step of selected) {
    if (!current()) break
    if (steps.some((one) => one.error === "Stopped: your Remy account changed.")) break
    const done: AppliedStep = { step: step.id, label: step.label, made: [] }
    steps.push(done)
    scope.progress?.(applied)
    if (step.kind === "event") {
      if (!calendar) { done.error = "No calendar Remy can add to."; continue }
      for (const [n, event] of (step.events ?? []).entries()) {
        if (gone(done)) break
        const sent = detail(event)
        const notes = withRef(sent.notes, generic(event) ? cardRef(step.id + ":" + n) : undefined)
        const response = await write({ type: "calendar.create", event: { ...sent, ...(notes ? { notes } : {}), calendar: calendar.id } }, step.id + ":" + n)
        const made = madeFrom(response)
        if (!made) { done.error = response?.type === "error" ? response.error : response ? "Calendar didn't confirm it." : unsure; if (response?.type !== "error") done.unconfirmed = true; break }
        done.made.push(item(calendar.id, "event", event.title, made))
        if (current()) scope.progress?.(applied)
      }
      continue
    }
    const task = step.task
    if (!task) continue
    const ref = generic(task) ? cardRef(step.id) : undefined
    const there = sameTask(where.tasks, detail(task).title, task.due, ref)
    if (there) { done.made.push({ part: there.id.startsWith("mac:") ? "mac" : "brain", kind: "task", id: there.id, title: task.title, existing: true, verified: true, undo: false }); continue }
    if (!list) { done.error = "No reminders list Remy can add to."; continue }
    if (gone(done)) break
    const sent = detail(task)
    const response = await write({ type: "tasks.create", task: { list: list.id, title: sent.title, ...(sent.due !== undefined ? { due: sent.due } : {}),
      ...(sent.due_all_day ? { due_all_day: true } : {}), ...(withRef(sent.notes, ref) ? { notes: withRef(sent.notes, ref) } : {}), ...(sent.due !== undefined && !sent.due_all_day ? { alert: true } : {}) } }, step.id)
    const made = madeFrom(response)
    if (!made) { done.error = response?.type === "error" ? response.error : response ? "Reminders didn't confirm it." : unsure; if (response?.type !== "error") done.unconfirmed = true; continue }
    done.made.push(item(list.id, "task", task.title, made))
    if (current()) scope.progress?.(applied)
  }
  return applied
}

/** An item as a yes sends it: its exact details folded in only when the person includes them. */
function sent<T extends { exact?: object }>(item: T, exact: boolean): Omit<T, "exact"> {
  const { exact: details, ...rest } = item
  return exact && details ? { ...rest, ...details } : rest
}

/** What one checked step writes, as the yes sends it: each entry's title, and its location when it has one. */
export function stepWrites(step: CardStep, exact: boolean): { title: string; place?: string }[] {
  if (step.kind === "event") return (step.events ?? []).map((event) => { const one = sent(event, exact); return { title: one.title, ...(one.place ? { place: one.place } : {}) } })
  return step.task ? [{ title: sent(step.task, exact).title }] : []
}

/** Whether any checked step has details (an amount, email link or cited source) that are left out unless the person includes them. */
export const hasExact = (card: TypedCard, chosen: Set<string>) =>
  card.steps.some((step) => chosen.has(step.id) && (step.events?.some((event) => event.exact) || step.task?.exact))

/** Where a yes would put this card's items, named on the card before the tap. */
export function destinations(card: TypedCard, chosen: Set<string>, where: { calendars: CalendarSource[]; lists: TaskList[] }): string[] {
  const { calendar, list } = cardTargets(card, chosen, where)
  const named = (name: string, kind: string, account?: string) => name + " " + kind + (account && account !== name ? " (" + account + ")" : "")
  return [calendar && named(calendar.name, "calendar", calendar.account), list && named(list.name, "list", list.account)].filter((one): one is string => Boolean(one))
}

function item(target: string, kind: "event" | "task", title: string, made: CardMade): MadeItem {
  const mac = target.startsWith("mac:")
  return { part: mac ? "mac" : "brain", kind, id: made.activity ?? "", title, ...(made.existing ? { existing: true } : {}),
    ...(made.verified !== undefined ? { verified: made.verified } : {}), undo: made.undo && !made.existing && Boolean(made.activity) }
}

/** Takes back what a card's yes added, and nothing it found already there; within the day only. */
export async function undoCard(client: CardClient, applied: Applied, now = Date.now(), account?: string): Promise<{ undone: number; failed: number; removed: string[] }> {
  if (now - applied.at >= UNDO_MS || (applied.account !== undefined && applied.account !== account)) return { undone: 0, failed: 0, removed: [] }
  const generation = client.state?.homeGeneration
  const items = applied.steps.flatMap((step) => step.made).filter((one) => one.undo)
  let failed = 0
  const removed: string[] = []
  for (const part of ["mac", "brain"] as const) {
    const activities = items.filter((m) => m.part === part).map((m) => m.id)
    if (!activities.length) continue
    if (client.state?.homeGeneration !== generation) { failed += activities.length; continue }
    const response = await client.cardWrite(part === "mac" ? { type: "undo", activities } : { type: "activity.undo", activities })
    if (response?.type === "undone") { removed.push(...response.undone); failed += response.failed.length }
    else failed += activities.length
  }
  return { undone: removed.length, failed, removed }
}

/** The card after a partial Undo: what was removed can't be undone again, and the rest keeps its Undo for a retry. */
export const afterUndo = (applied: Applied, removed: string[]): Applied => ({ ...applied, steps: applied.steps.map((step) => ({ ...step,
  made: step.made.map((m) => removed.includes(m.id) ? { ...m, undo: false, removed: true } : m) })) })

/** Steps a person chose, counting each calendar step's events as items, for the button's "Add 4 items". */
export const itemCount = (steps: CardStep[], chosen: Set<string>) => steps.filter((s) => chosen.has(s.id)).length

/** What each card's yes made, kept on this Mac for a day so Undo survives a reload. */
export function loadApplied(now = Date.now()): Record<string, Applied> {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Applied>
    return Object.fromEntries(Object.entries(all).filter(([, one]) => now - one.at < UNDO_MS))
  } catch {
    return {}
  }
}

export function saveApplied(applied: Applied | { suggestion: string; remove: true }) {
  try {
    const all = loadApplied()
    if ("remove" in applied) delete all[applied.suggestion]
    else all[applied.suggestion] = applied
    localStorage.setItem(KEY, JSON.stringify(all))
  } catch {
    return
  }
}
