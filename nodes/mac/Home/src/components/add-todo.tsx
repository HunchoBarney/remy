import { useEffect, useState } from "react"
import { Check, ListPlus } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import type { FeedItem, Task, TaskList } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { taskDeadline } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { appName } from "./evidence"

/** Needs you items that are a job to do, not just a reply: a deadline, an assignment, a review, or something he said he would do. */
export const asksForAToDo = (item: FeedItem) => item.due_at !== undefined || item.kind === "due" || item.kind === "assigned" || item.kind === "review" || item.kind === "promised"

/** The list a new to-do goes to: the Mac's default Reminders list first, then any default, then any list he can write to. */
export function toDoList(lists: TaskList[] | undefined) {
  const writable = (lists ?? []).filter((l) => l.writable)
  return writable.find((l) => l.default && l.id.startsWith("mac:")) ?? writable.find((l) => l.default) ?? writable.find((l) => l.id.startsWith("mac:")) ?? writable[0]
}

/** What the to-do says: its title, its due date (the item's, else today), and a link back to where it came from. */
export function toDoFor(item: FeedItem, now = clock()) {
  const today = new Date(now); today.setHours(0, 0, 0, 0)
  const title = item.kind === "review" ? `Review “${item.title}”` : item.title
  const source = `From ${appName(item.app).replace(/^./, (c) => c.toUpperCase())}${item.from?.name ? ` · ${item.from.name}` : ""}`
  return {
    title,
    due: item.due_at ?? today.getTime(),
    due_all_day: item.due_at === undefined,
    notes: item.url ? `${source}: ${item.url}` : source,
  }
}

/** Whether an open to-do already carries this item: the same title, or a link back to it. */
export const alreadyToDo = (item: FeedItem, tasks: Task[] | undefined) =>
  (tasks ?? []).some((t) => !t.done && (t.title === toDoFor(item).title || Boolean(item.url && (t.url === item.url || t.notes?.includes(item.url)))))

/** “Add to to-dos”: one press is the yes. It lands in To do with its due date and a link to the email or issue. */
/** look: "icon" for hover rows, "short" for a card that already has three buttons, "full" otherwise. */
export function AddToDo({ item, look = "full", className }: { item: FeedItem; look?: "icon" | "short" | "full"; className?: string }) {
  const client = useClient()
  const { tasks, errors, stale } = useRemyState()
  const [added, setAdded] = useState(false)
  const target = `todo-${item.id}`
  const failed = errors[target]
  useEffect(() => {
    if (!failed) return
    setAdded(false)
    toast.error(failed)
    client.clearError(target)
  }, [failed, client, target])
  const list = toDoList(tasks?.lists)
  const has = added || alreadyToDo(item, tasks?.tasks)
  const waiting = stale.feed !== undefined || stale.tasks !== undefined
  if (!list && !has) return null
  const todo = toDoFor(item)
  const due = taskDeadline(todo.due, todo.due_all_day, clock())?.context ?? ""
  const add = () => {
    if (!list || has || waiting) return
    setAdded(true)
    client.send({ type: "tasks.create", task: { list: list.id, ...todo } }, target)
    toast(`Added to ${list.name}`, { description: `${todo.title}, ${due}` })
  }
  const label = has ? "In your to-dos" : `Add to to-dos, ${due}`
  if (look === "icon") {
    return (
      <Button key={waiting ? "saved" : "live"} size="icon-xs" variant="ghost" aria-label={label} title={label} aria-disabled={waiting || undefined} disabled={has} onClick={add} className={cn("rounded-full text-muted-foreground", className)}>
        {has ? <Check /> : <ListPlus />}
      </Button>
    )
  }
  return (
    <Button key={waiting ? "saved" : "live"} size="xs" variant="ghost" aria-label={label} aria-disabled={waiting || undefined} disabled={has} onClick={add} className={cn("rounded-full px-2 text-muted-foreground disabled:opacity-100", className)}>
      {has ? <><Check /> {look === "short" ? "To-do" : "In to-dos"}</> : <><ListPlus /> {look === "short" ? "To-do" : "Add to to-dos"}</>}
    </Button>
  )
}
