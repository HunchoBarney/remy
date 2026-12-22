import { useState } from "react"
import { Check, Minus, Search } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import type { MailRow } from "@/lib/mail"
import { mailKey } from "@/lib/mail-rows"
import { labelColor } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useDesk, useMail } from "./use-mail"

/** His labels over the conversations he picked. Return puts the one he's on and closes; a click leaves it open for more. */
export function LabelCard({ rows: picked, onClose }: { rows: MailRow[]; onClose: () => void }) {
  const desk = useDesk()
  const accounts = useMail((state) => state.accounts) ?? []
  useMail((state) => state.revision)
  const [text, setText] = useState("")
  const [at, setAt] = useState(0)
  const rows = picked.map((row) => desk.row(mailKey(row)) ?? row)
  const names = new Map<string, Map<string, string>>()
  for (const account of accounts) if (rows.some((row) => row.account === account.key)) for (const label of account.labels) if (label.kind === "user") names.set(label.name, (names.get(label.name) ?? new Map()).set(account.key, label.id))
  const found = [...names].filter(([name]) => name.toLowerCase().includes(text.trim().toLowerCase())).sort(([a], [b]) => a.localeCompare(b))
  const has = (ids: Map<string, string>) => rows.filter((row) => row.labels.includes(ids.get(row.account) ?? "")).length
  const flip = ([, ids]: [string, Map<string, string>]) => {
    const on = has(ids) < rows.filter((row) => ids.has(row.account)).length
    for (const [account, label] of ids) {
      const mine = rows.filter((row) => row.account === account)
      if (mine.length) void desk.change(mine, { label, on })
    }
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} aria-describedby={undefined} className="gap-1.5 p-2 sm:max-w-xs">
        <DialogTitle className="sr-only">Labels</DialogTitle>
        <InputGroup className="h-9 rounded-lg">
          <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          <InputGroupInput autoFocus aria-label="Find a label" placeholder="Label" autoComplete="off" spellCheck={false} value={text} onChange={(e) => { setText(e.target.value); setAt(0) }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setAt(Math.min(found.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))) }
              else if (e.key === "Enter" && found[at] && !e.nativeEvent.isComposing) { e.preventDefault(); flip(found[at]); onClose() }
            }} />
        </InputGroup>
        <ul role="listbox" aria-label="Labels" aria-multiselectable className="max-h-72 overflow-y-auto">
          {found.map((entry, i) => {
            const count = has(entry[1])
            return (
              <li key={entry[0]} role="option" aria-selected={count > 0} onMouseMove={() => setAt(i)} onClick={() => flip(entry)} className={cn("flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-body", i === at && "bg-accent")}>
                <span aria-hidden className="size-2 shrink-0 rounded-[3px]" style={{ background: labelColor(entry[0]) }} />
                <span className="min-w-0 flex-1 truncate">{entry[0]}</span>
                {count === rows.length ? <Check className="size-3.5" /> : count > 0 && <Minus className="size-3.5" />}
              </li>
            )
          })}
        </ul>
        {!found.length && <p className="px-2.5 py-2 text-small text-muted-foreground">No labels</p>}
      </DialogContent>
    </Dialog>
  )
}
