import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { Check, Copy, PhoneCall as PhoneIcon, PhoneIncoming, PhoneOutgoing } from "lucide-react"
import type { Phone, PhoneCall, PhoneChanges } from "@/bridge/types"
import { InlineError } from "@/components/inline-error"
import { PressRow } from "@/components/press-row"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { usePhone } from "@/hooks/use-phone"
import { clock } from "@/lib/clock"
import { clock as timeOf } from "@/lib/format"
import { callTitle, callWhen, outcomeText, over, pinProblem, readNumber, showNumber, US_ONLY } from "@/lib/phone"
import { cn } from "@/lib/utils"
import { Group, Row } from "./settings"
import { useWords } from "@/hooks/use-words"

const small = "shrink-0 rounded-full px-2.5"
const field = "h-7 rounded-md border bg-background px-2 text-[12.5px] tabular outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"

function Failure({ target }: { target: string }) {
  const { line, errors } = usePhone()
  return errors[target] ? <div className="px-3.5 pb-2.5"><InlineError message={errors[target]} onDismiss={() => line.clearError(target)} /></div> : null
}

function Copied({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1600)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Button size="icon-sm" variant="ghost" aria-label={copied ? "Copied" : "Copy number"} title="Copy number" className="rounded-full text-muted-foreground" onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {})}>
      {copied ? <Check /> : <Copy />}
    </Button>
  )
}

/** Remy's number, large, with a call to his own phone one press away. */
function RemyNumber({ phone }: { phone: Phone }) {
  const { line, busy, errors, ready, paused } = usePhone()
  const missing = [!phone.owner_number && "your number", !phone.pin_set && "a PIN"].filter(Boolean).join(" and ")
  const calling = busy.ring || phone.calls.some((c) => c.kind === "you" && c.direction === "out" && !over(c))
  return (
    <div className="mb-6 rounded-[16px] border bg-card px-4 py-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1 text-[24px] leading-[30px] font-semibold tracking-[-0.02em] tabular"><span className="select-text wrap-anywhere">{showNumber(phone.number)}</span><Copied text={phone.number} /></p>
          {missing && <p className="mt-0.5 text-[12.5px] text-coral">Remy refuses every call until you add {missing}</p>}
        </div>
        <Button size="sm" className="rounded-full px-3.5 active:scale-[0.97]" disabled={!ready || paused || calling || Boolean(missing)} onClick={() => line.ring()}><PhoneIcon /> {calling ? "Calling you…" : "Call me now"}</Button>
      </div>
      <InlineError message={errors.ring} onDismiss={() => line.clearError("ring")} />
    </div>
  )
}

function Locked({ until }: { until: number }) {
  const { line, busy, errors, ready } = usePhone()
  return (
    <div role="status" className="mb-5 rounded-[16px] border border-coral/40 bg-card px-3.5 py-2.5">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-[12.5px] text-coral"><span className="font-medium">Locked after too many wrong PINs</span> · until {timeOf(until)}</p>
        <Button size="xs" className={small} disabled={!ready || busy["set-unlock"]} onClick={() => line.save({ unlock: true })}>{busy["set-unlock"] ? "Unlocking…" : "Unlock"}</Button>
      </div>
      <InlineError message={errors["set-unlock"]} onDismiss={() => line.clearError("set-unlock")} />
    </div>
  )
}

/** One short form over the window. It closes only once Remy has saved. */
function Form({ open, close, title, note, target, valid, submit, children }: { open: boolean; close: () => void; title: string; note?: string; target: string; valid: boolean; submit: () => Promise<boolean>; children: ReactNode }) {
  const { line, busy, errors, ready } = usePhone()
  const saving = busy[target]
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (valid && ready && !saving && await submit()) close()
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { line.clearError(target); close() } }}>
      <DialogContent {...(note ? {} : { "aria-describedby": undefined })} className="motion-reduce:animate-none sm:max-w-[360px]">
        <form onSubmit={save} className="contents">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {note && <DialogDescription className="text-small">{note}</DialogDescription>}
          </DialogHeader>
          <div className="space-y-2">
            {children}
            <InlineError message={errors[target]} onDismiss={() => line.clearError(target)} />
          </div>
          <DialogFooter>
            <Button type="submit" disabled={!valid || !ready || saving} className="rounded-full px-4">{saving ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Problem({ id, children }: { id: string; children?: string }) {
  return children ? <p id={id} role="alert" className="text-small text-destructive">{children}</p> : null
}

/** A text setting shown as its value, changed in a dialog. */
function TextRow({ label, name, hint, value, suggested = "", note, read, primary, inputProps }: {
  label: string
  name: "owner_number" | "owner_name" | "callback_number"
  hint?: string
  value?: string
  suggested?: string
  note?: string
  read: (text: string) => { value: string } | { problem: string }
  primary?: boolean
  inputProps?: React.ComponentProps<"input">
}) {
  const { line, ready } = usePhone()
  const number = name !== "owner_name"
  const show = (raw: string) => (number ? showNumber(raw) : raw)
  const [open, setOpen] = useState(false)
  const [typing, setText] = useWords<string>("phone:" + name)
  const text = typing ?? (value || suggested ? show(value ?? suggested) : "")
  const [checked, setChecked] = useState(false)
  const id = useId()
  const shown = value && show(value)
  const answer = read(text)
  const wrong = checked && "problem" in answer ? answer.problem : undefined
  const typed = (input: HTMLInputElement) => {
    const whole = number && input.selectionStart === input.value.length && readNumber(input.value)
    setText(whole ? showNumber(whole) : input.value)
    setChecked(false)
  }
  return (
    <>
      <Row label={label} hint={hint}>
        {shown && <span className="max-w-[45%] min-w-0 truncate text-[12.5px] text-muted-foreground tabular" title={shown}>{shown}</span>}
        <Button size="xs" variant={primary ? "default" : "pill"} className={small} disabled={!ready} aria-label={`${label}: ${value ? "change" : "add"}`} onClick={() => { setChecked(false); setOpen(true) }}>{value ? "Change…" : "Add…"}</Button>
      </Row>
      <Form open={open} close={() => setOpen(false)} title={label} note={note} target={`set-${name}`} valid={Boolean(text.trim())} submit={async () => {
        setChecked(true)
        const saved = "value" in answer && await line.save({ [name]: answer.value } as PhoneChanges)
        if (saved) setText(undefined)
        return saved
      }}>
        <Input autoFocus value={text} onChange={(event) => typed(event.target)} aria-label={label} aria-invalid={Boolean(wrong) || undefined} aria-describedby={wrong ? id : undefined} autoComplete="off" {...inputProps} />
        <Problem id={id}>{wrong}</Problem>
      </Form>
    </>
  )
}

/** Sets the PIN. What he typed leaves the window with Save and is cleared at once, whatever the answer. */
function PinRow({ set, primary }: { set: boolean; primary: boolean }) {
  const { line, ready } = usePhone()
  const [open, setOpen] = useState(false)
  const [pin, setPin] = useState("")
  const [again, setAgain] = useState("")
  const [problem, setProblem] = useState<string>()
  const first = useRef<HTMLInputElement>(null)
  const id = useId()
  const clear = () => { setPin(""); setAgain("") }
  const digits = (text: string) => text.replace(/\D/g, "").slice(0, 10)
  const input = { type: "password", inputMode: "numeric", autoComplete: "new-password", "aria-invalid": problem ? true : undefined, "aria-describedby": problem ? id : undefined, className: "tabular tracking-[0.2em]" } as const
  return (
    <>
      <Row label="PIN">
        {set && <span className="text-[12.5px] text-muted-foreground">Set</span>}
        <Button size="xs" variant={primary ? "default" : "pill"} className={small} disabled={!ready} aria-label={set ? "Change PIN" : "Set PIN"} onClick={() => { clear(); setProblem(undefined); setOpen(true) }}>{set ? "Change…" : "Set…"}</Button>
      </Row>
      <Form open={open} close={() => { clear(); setOpen(false) }} title={set ? "Change PIN" : "Set PIN"} note="6 to 10 digits" target="set-pin" valid={Boolean(pin && again)} submit={async () => {
        const wrong = pinProblem(pin, again)
        setProblem(wrong)
        if (wrong) return false
        const saving = line.save({ pin })
        clear()
        const saved = await saving
        if (!saved) first.current?.focus()
        return saved
      }}>
        <Input ref={first} autoFocus {...input} aria-label="New PIN" placeholder="New PIN" value={pin} onChange={(event) => { setPin(digits(event.target.value)); setProblem(undefined) }} />
        <Input {...input} aria-label="New PIN again" placeholder="Again" value={again} onChange={(event) => { setAgain(digits(event.target.value)); setProblem(undefined) }} />
        <Problem id={id}>{problem}</Problem>
      </Form>
    </>
  )
}

function SwitchRow({ label, hint, name, on, disabled }: { label: string; hint?: string; name: "call_me" | "other_phones" | "calls_for_you"; on: boolean; disabled?: boolean }) {
  const { line, busy, ready } = usePhone()
  const target = `set-${name}`
  return (
    <div>
      <Row label={label} hint={hint}>
        <Switch checked={busy[target] ? !on : on} aria-busy={busy[target]} disabled={!ready || disabled} onCheckedChange={(next) => line.save({ [name]: next } as PhoneChanges)} aria-label={label} />
      </Row>
      <Failure target={target} />
    </div>
  )
}

/** A value typed in place: it saves when he leaves the field, waits for the save before it, and goes back if Remy refuses. */
function useTyped<T>(saved: T, busy: boolean, ready: boolean, save: (value: T) => Promise<boolean>) {
  const [draft, setDraft] = useState<T>()
  const [left, setLeft] = useState(false)
  const send = useRef(save)
  send.current = save
  const value = draft ?? saved
  const same = JSON.stringify(value) === JSON.stringify(saved)
  useEffect(() => {
    if (!left || busy) return
    setLeft(false)
    if (draft === undefined) return
    if (same || !ready) return setDraft(undefined)
    void send.current(draft).then(() => setDraft((now) => (now === draft ? undefined : now)))
  }, [left, busy, ready, same, draft])
  return { value, change: setDraft as (value: T) => void, leave: () => setLeft(true) }
}

const enterLeaves = (event: React.KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") event.currentTarget.blur() }

function QuietRow({ quiet }: { quiet: Phone["quiet"] }) {
  const { line, busy, ready } = usePhone()
  const { value, change, leave } = useTyped(quiet, Boolean(busy["set-quiet"]), ready, (next) => line.save({ quiet: next }))
  const time = (part: "from" | "to", label: string) => (
    <input type="time" required value={value[part]} disabled={!ready} aria-label={label} onChange={(event) => { if (event.target.value) change({ ...value, [part]: event.target.value }) }} onBlur={leave} onKeyDown={enterLeaves} className={field} />
  )
  return (
    <div>
      <Row label="Quiet hours">
        <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground">{time("from", "Quiet from")} to {time("to", "Quiet until")}</span>
      </Row>
      <Failure target="set-quiet" />
    </div>
  )
}

function MinutesRow({ phone }: { phone: Phone }) {
  const { line, busy, ready } = usePhone()
  const { value, change, leave } = useTyped(String(phone.day_minutes), Boolean(busy["set-day_minutes"]), ready, (next) => line.save({ day_minutes: Math.min(240, Math.max(5, Math.round(+next) || 5)) }))
  const used = Math.ceil(phone.used_minutes)
  return (
    <div>
      <Row label="Minutes a day" hint={<span className={cn("tabular", used >= phone.day_minutes && "text-coral")}>{used} of {phone.day_minutes} used today</span>}>
        <input type="number" min={5} max={240} step={5} value={value} disabled={!ready} aria-label="Minutes a day" onChange={(event) => change(event.target.value)} onBlur={leave} onKeyDown={enterLeaves} className={cn(field, "w-[76px] text-right")} />
      </Row>
      <Failure target="set-day_minutes" />
    </div>
  )
}

function CallRow({ call, now }: { call: PhoneCall; now: number }) {
  const Direction = call.direction === "in" ? PhoneIncoming : PhoneOutgoing
  const missed = over(call) && call.outcome !== "answered" && call.state !== "cancelled"
  const result = call.outcome === "declined" || !call.summary ? outcomeText(call) : call.summary
  return (
    <PressRow label={`${callTitle(call)}, ${callWhen(call, now)}. ${outcomeText(call)}`} detail={{ kind: "call", id: call.id }} className="items-center px-3.5 py-2.5">
      <Direction className={cn("size-4 shrink-0", missed ? "text-coral" : "text-muted-foreground")} strokeWidth={1.75} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px]"><bdi>{callTitle(call)}</bdi></p>
        <p className="truncate text-[11.5px] leading-[16px] text-muted-foreground">{result}</p>
      </div>
      <span className="shrink-0 text-[11.5px] text-muted-foreground tabular">{callWhen(call, now)}</span>
    </PressRow>
  )
}

export function PhoneSettings() {
  const { line, phone, errors, ready } = usePhone()
  const [, tick] = useState(0)
  const now = clock()
  const locked = phone?.locked_until !== undefined && phone.locked_until > now ? phone.locked_until : undefined
  useEffect(() => {
    if (!locked) return
    const timer = setTimeout(() => tick((n) => n + 1), Math.min(locked - clock() + 50, 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [locked])
  if (!phone) {
    if (errors.load) return <div className="rounded-[16px] border bg-card px-3.5 pt-1 pb-3"><InlineError message={errors.load} onRetry={ready ? () => line.load() : undefined} /></div>
    if (!ready) return <p className="px-3 text-small text-muted-foreground">Offline</p>
    return <div className="space-y-3" aria-busy>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-[16px]" />)}</div>
  }
  const number = (text: string) => {
    const value = readNumber(text)
    return !value ? { problem: US_ONLY } : value === phone.number ? { problem: "That's Remy's own number." } : { value }
  }
  const canCallOut = Boolean(phone.owner_name && phone.callback_number)
  const tel = { type: "tel", placeholder: "(415) 555-0134" } as const
  return (
    <>
      {locked && <Locked until={locked} />}
      <RemyNumber phone={phone} />
      <Group title="You">
        <TextRow label="Your number" name="owner_number" value={phone.owner_number} read={number} primary={!phone.owner_number} inputProps={tel} />
        <PinRow set={phone.pin_set} primary={Boolean(phone.owner_number) && !phone.pin_set} />
        <SwitchRow label="Allow my PIN from other phones" name="other_phones" on={phone.other_phones} />
      </Group>
      <Group title="Calls to you">
        <SwitchRow label="Remy can call me when something needs me" name="call_me" on={phone.call_me} />
        <QuietRow quiet={phone.quiet} />
      </Group>
      <Group title="Calls for you">
        <TextRow label="Name Remy gives" name="owner_name" value={phone.owner_name} read={(text) => { const name = text.trim(); return name && [...name].length <= 40 ? { value: name } : { problem: "Use 1 to 40 characters." } }} inputProps={{ maxLength: 80 }} />
        <TextRow label="Callback number" name="callback_number" hint="Given to the businesses Remy calls" note="Given to the businesses Remy calls" value={phone.callback_number} suggested={phone.owner_number} read={number} inputProps={tel} />
        <SwitchRow label="Let Remy call businesses for me" name="calls_for_you" on={phone.calls_for_you} hint={canCallOut ? undefined : "Needs the name and callback number"} disabled={!canCallOut && !phone.calls_for_you} />
      </Group>
      <Group title="Limit">
        <MinutesRow phone={phone} />
      </Group>
      <Group title="Calls">
        {phone.calls.length ? phone.calls.map((call) => <div key={call.id}><CallRow call={call} now={now} /></div>) : <p className="px-3.5 py-3 text-[13px] text-muted-foreground">No calls yet</p>}
      </Group>
    </>
  )
}
