import { useRef, useState } from "react"
import { Check, Minus, Pencil, Plus, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import type { LabelEdit, MailAccount, MailLabel, MailRow } from "@/lib/mail"
import { mailKey } from "@/lib/mail-rows"
import { labelColor } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { targets } from "./actions"
import { useDesk, useMail } from "./use-mail"

const match = (name: string) => name.trim().normalize("NFKC").toLowerCase()
const count = (n: number) => n === 1 ? "1 conversation" : n + " conversations"

export function LabelCard({ rows, onClose }: { rows: MailRow[]; onClose: () => void }) {
  const desk = useDesk()
  const state = useMail((s) => s)
  const keys = new Set(rows.map((row) => row.account))
  const boxes = state.accounts?.filter((box) => keys.has(box.key)) ?? []
  const missing = boxes.length !== keys.size || boxes.some((item) => item.error || item.labelsFor === null || (!item.labelsFor && !item.address))
  const [chosen, choose] = useState(!missing && keys.size === 1 ? boxes[0] : undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const latest = state.accounts?.find((item) => item.key === chosen?.key)
  const box = busy && !latest?.labelsFor ? chosen : latest
  const current = targets(desk)
  const selected = new Set(current.map(mailKey))
  const changed = rows.length !== selected.size || rows.some((row) => !selected.has(mailKey(row)))
  const [offline, setOffline] = useState(false)
  if (!state.online && !offline) setOffline(true)
  const error = box?.labelsFor === null ? "Gmail couldn’t verify this mailbox. Refresh Mail and try again." : offline ? "Connection interrupted. Reopen Labels when you’re connected." : !keys.size || changed || (chosen && (!box || box.error || box.labelsFor !== chosen.labelsFor || box.address !== chosen.address))
    ? "The mailbox or selection changed. Reopen Labels." : undefined
  const [result, setResult] = useState("")
  return (
    <Dialog open onOpenChange={(open) => { if (!open && (!busy || error)) onClose() }}>
      <DialogContent showCloseButton={false} aria-describedby={undefined} className="max-h-[85dvh] min-w-0 grid-cols-1 gap-2 overflow-y-auto p-3 sm:max-w-sm">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-body">Labels</DialogTitle>
          <Button size="sm" variant="ghost" disabled={busy && !error} onClick={onClose}>Close</Button>
        </div>
        {result || error ? <p role="alert" className="text-body">{result || error}</p> : !chosen && missing ? (
          <>
            <p role="status" className="text-body">Some mailbox details are unavailable. Refresh to try again.</p>
            <Button disabled={refreshing} onClick={async () => {
              setRefreshing(true)
              await desk.accounts(true).catch(() => {})
              setRefreshing(false)
            }}>{refreshing ? "Refreshing…" : "Refresh mailboxes"}</Button>
          </>
        ) : box ? (
          <MailboxLabels box={box} rows={current.filter((row) => row.account === box.key)} busy={busy} setBusy={setBusy} setResult={setResult} onClose={onClose} />
        ) : (
          <>
            <p className="text-small text-muted-foreground">Choose one mailbox</p>
            {boxes.map((item) => (
              <Button key={item.key} variant="ghost" className="h-auto justify-start whitespace-normal py-2 text-left [overflow-wrap:anywhere]" onClick={() => choose(item)}>
                {item.labelsFor ?? item.address ?? "Mailbox unavailable"}
              </Button>
            ))}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function MailboxLabels({ box, rows, busy, setBusy, setResult, onClose }: {
  box: MailAccount; rows: MailRow[]; busy: boolean; setBusy: (busy: boolean) => void; setResult: (text: string) => void; onClose: () => void
}) {
  const desk = useDesk()
  const [text, setText] = useState("")
  const [at, setAt] = useState(0)
  const [edit, setEdit] = useState<LabelEdit>()
  const pending = useRef(false)
  const query = match(text)
  const found = box.labels.filter((item) => item.kind === "user" && match(item.name).includes(query)).sort((a, b) => a.name.localeCompare(b.name))
  const taken = (name: string, except?: string) => box.labels.some((item) => item.id !== except && match(item.name) === match(name))
  const threads = rows.map((row) => row.id)
  const applied = (label: MailLabel) => rows.filter((row) => row.labels.includes(label.id)).length
  const toggle = (item: MailLabel) => {
    const on = applied(item) < rows.length
    if (!box.labelsFor) {
      void desk.change(rows, { label: item.id, on })
      return onClose()
    }
    setEdit({ kind: on ? "apply" : "remove", label: item.id, before: item.name, threads })
  }
  const create = box.labelsFor && query && !taken(text) && text.trim().length <= 225
  const next = edit && "name" in edit ? edit.name.trim() : ""
  const problem = !edit ? "" : edit.kind !== "create" && !box.labels.some((item) => item.kind === "user" && item.id === edit.label && item.name === edit.before)
    ? "This label changed. Reopen Labels." : "threads" in edit && edit.threads.length > 100 ? "Choose up to 100 conversations."
    : "name" in edit && taken(next, edit.kind === "rename" ? edit.label : undefined) ? "That name is already in use." : ""
  const save = async () => {
    if (!edit || pending.current || !box.labelsFor || problem || (edit.kind === "rename" && (!next || next === edit.before))) return
    pending.current = true
    setBusy(true)
    try {
      const done = await desk.editLabel(box.key, box.labelsFor, "name" in edit ? { ...edit, name: next } : edit)
      if ("threads" in edit && done !== edit.threads.length) {
        setResult((edit.kind === "create" ? "Label created. " : "") + "Gmail confirmed " + done + " of " + count(edit.threads.length) + ". Check the rest before trying again.")
      } else onClose()
    } catch (error) {
      setResult(error instanceof Error && error.message !== "Gmail didn't answer" ? error.message : "Gmail didn’t confirm the change. Check your labels before trying again.")
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const action = edit && ({ create: "Create and apply", rename: "Rename", delete: "Delete label", apply: "Apply", remove: "Remove from selection" })[edit.kind]
  return (
    <>
      <p className="text-small text-muted-foreground [overflow-wrap:anywhere]"><bdi>{box.labelsFor ?? box.address ?? box.name}</bdi></p>
      {edit ? (
        <>
          <p className="text-body [overflow-wrap:anywhere]">
            {edit.kind === "delete" ? <>Delete <bdi>“{edit.before}”</bdi> from every message in this mailbox? All messages will stay.</>
              : edit.kind === "rename" ? <>Rename <bdi>“{edit.before}”</bdi> everywhere in this mailbox</>
              : <>{edit.kind === "create" ? "Create and apply" : edit.kind === "apply" ? "Apply" : "Remove"} <bdi>“{"name" in edit ? edit.name : edit.before}”</bdi> {edit.kind === "remove" ? "from" : "to"} all messages in {count(edit.threads.length)}{edit.kind === "remove" ? ". The label will stay in Gmail." : "."}</>}
          </p>
          {edit.kind === "rename" && (
            <InputGroup>
              <InputGroupInput autoFocus disabled={busy} aria-label="New label name" value={edit.name} maxLength={225} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
            </InputGroup>
          )}
          {"threads" in edit && <ul className="max-h-32 overflow-y-auto text-small text-muted-foreground [overflow-wrap:anywhere]">{rows.map((row) => <li key={row.id}>{row.subject || "(No subject)"}</li>)}</ul>}
          {edit.kind === "rename" && next && next !== edit.before && <p className="text-small text-muted-foreground [overflow-wrap:anywhere]">New name: <bdi>{next}</bdi></p>}
          {problem && <p role="alert" className="text-small text-destructive">{problem}</p>}
          <div className="flex flex-wrap justify-end gap-1">
            {edit.kind === "rename" && <Button variant="ghost" className="mr-auto text-destructive" disabled={busy} onClick={() => setEdit({ kind: "delete", label: edit.label, before: edit.before })}>Delete…</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => setEdit(undefined)}>Cancel</Button>
            <Button variant={edit.kind === "delete" ? "destructive" : "primary"} disabled={busy || !!problem || (edit.kind === "rename" && (!next || next === edit.before))} onClick={save}>{busy ? "Saving…" : action}</Button>
          </div>
        </>
      ) : (
        <>
          <InputGroup className="h-9 rounded-lg">
            <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
            <InputGroupInput autoFocus aria-label="Find a label" placeholder="Find a label" autoComplete="off" spellCheck={false} value={text} onChange={(e) => { setText(e.target.value); setAt(0) }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault()
                  const index = Math.max(0, Math.min(found.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))
                  setAt(index)
                  e.currentTarget.closest('[role="dialog"]')?.querySelectorAll("li")[index]?.scrollIntoView({ block: "nearest" })
                } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  if (found[at]) toggle(found[at])
                  else if (create) setEdit({ kind: "create", name: text.trim(), threads })
                }
              }} />
          </InputGroup>
          {create && <Button variant="ghost" className="h-auto justify-start whitespace-normal py-1.5 text-left" onClick={() => setEdit({ kind: "create", name: text.trim(), threads })}><Plus /><span className="min-w-0 [overflow-wrap:anywhere]">Create “{text.trim()}”</span></Button>}
          <ul aria-label="Labels" className="max-h-72 overflow-y-auto">
            {found.map((item, i) => {
              const n = applied(item)
              return (
                <li key={item.id} onMouseMove={() => setAt(i)} className={cn("flex items-center gap-1 rounded-lg", i === at && "bg-accent")}>
                  <Button variant="ghost" title={item.name} aria-pressed={n === rows.length ? true : n ? "mixed" : false} onClick={() => toggle(item)} className="h-8 min-w-0 flex-1 shrink justify-start gap-2">
                    <span aria-hidden className="size-2 shrink-0 rounded-[3px]" style={{ background: labelColor(item.name) }} />
                    <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
                    {n === rows.length ? <Check /> : n > 0 && <Minus />}
                  </Button>
                  {box.labelsFor && <Button size="icon-sm" variant="ghost" aria-label={"Manage " + item.name} onClick={() => setEdit({ kind: "rename", label: item.id, before: item.name, name: item.name })}><Pencil /></Button>}
                </li>
              )
            })}
          </ul>
          {!found.length && !create && <p className="p-2 text-small text-muted-foreground">{text.trim().length > 225 ? "Use up to 225 characters." : query && taken(text) ? "That name is reserved." : "No labels"}</p>}
        </>
      )}
    </>
  )
}
