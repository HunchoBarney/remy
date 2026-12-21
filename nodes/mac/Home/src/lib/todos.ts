import type { Task } from "@/bridge/types"
import { clock, dayLabel } from "./format"

/** How many dated to-dos Home's To do always shows. */
export const TODO_ROWS = 3

export function undatedCount(tasks: Task[]) {
  return tasks.filter((t) => !t.done && t.due === undefined).length
}

/** A to-do's due date as To do shows it: "Overdue", "4:00 PM" or "Today", "Tomorrow", "Fri", or "Dec 19". */
export function dueText(t: { due?: number; due_all_day?: boolean; done?: boolean }, now: number) {
  const due = t.due ?? now
  const today = new Date(now); today.setHours(0, 0, 0, 0)
  const overdue = !t.done && due < (t.due_all_day ? today.getTime() : now)
  const day = dayLabel(due, now)
  const text = overdue ? "Overdue" : day === "Today" ? (t.due_all_day ? "Today" : clock(due)) : day === "Tomorrow" ? "Tomorrow"
    : due - today.getTime() < 7 * 86_400_000 ? new Date(due).toLocaleDateString("en-US", { weekday: "short" }) : day
  return { text, overdue }
}

/** To do's rows: the next open to-dos with a due date, soonest (so overdue) first, plus any checked off here so they can be unchecked. */
export function nextToDos(tasks: Task[], checked: readonly string[], rows = TODO_ROWS) {
  const dated = tasks.filter((t) => t.due !== undefined).sort((a, b) => a.due! - b.due!)
  const open = dated.filter((t) => !t.done)
  const shown = open.slice(0, rows)
  return { rows: [...shown, ...dated.filter((t) => t.done && checked.includes(t.id))].sort((a, b) => a.due! - b.due!), shown: shown.length, open: open.length }
}
