import type { FocusEventHandler, Ref } from "react"
import { Button } from "@/components/ui/button"
import { quickTodo } from "@/lib/quick-todo"
import { cn } from "@/lib/utils"
import type { useRun } from "@/work/store"
import { IssueGlyph } from "../bits"

export function addToDo(run: ReturnType<typeof useRun>, text: string, key: string) {
  const { title, due } = quickTodo(text, Date.now())
  return run({ type: "issue.create", key, title, patch: { assignee: "me", ...(due && { due }) } })
}

type Props = {
  input?: Ref<HTMLInputElement>
  label: string
  placeholder?: string
  title: string
  change: (text: string) => void
  add: () => Promise<unknown>
  cancel: () => void
  onBlur?: FocusEventHandler<HTMLInputElement>
  showCancel?: boolean
  adding?: boolean
  className?: string
}

export function IssueEntry({ input, label, placeholder = label, title, change, add, cancel, onBlur, showCancel, adding, className }: Props) {
  return <form className={cn("flex h-10 shrink-0 items-center gap-2.5 rounded-card border bg-card px-3 focus-within:ring-2 focus-within:ring-ring/40", className)}
    onSubmit={(e) => { e.preventDefault(); if (!adding && title.trim()) void add() }}>
    <IssueGlyph state="todo" />
    <input ref={input} autoFocus aria-label={label} placeholder={placeholder} value={title} readOnly={adding} onChange={(e) => change(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); if (!adding) cancel() } }} onBlur={onBlur} className="min-w-0 flex-1 bg-transparent text-body outline-none" />
    {showCancel && <Button type="button" size="xs" variant="ghost" disabled={adding} onClick={cancel}>Cancel</Button>}
    <Button type="submit" variant="primary" size="xs" disabled={adding || !title.trim()} className="rounded-full px-3">{adding ? "Adding…" : "Add"}</Button>
  </form>
}
