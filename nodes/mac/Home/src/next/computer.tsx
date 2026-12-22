import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react"
import { Check, Copy, RotateCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ago } from "@/lib/format"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import type { Computers } from "@/views/devices"
import { Group, Row } from "@/views/settings"
import { live, type Computer, type Invite } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { useMinute } from "./bits"

const engineNames: Record<string, string> = { codex: "Codex", claude: "Claude" }

/** The computers that only do coding work, for the Devices list. `work` is what one is doing. */
export function useComputers(work: (id: string) => ReactNode): Computers {
  const { computers, threads, offline, adds } = useWork()
  const now = useMinute()
  const run = useRun()
  return {
    list: computers.map((c) => {
      const busy = threads.filter((t) => t.runner_id === c.id && live(t.state)).length
      const status = offline ? "Can't check" : !c.engines.length ? "Setting up" : !c.online ? "Offline" + (c.seen_at ? " · " + ago(c.seen_at, now) : "") : busy ? busy + " working" : "Ready to code"
      const online = !offline && c.online
      return {
        id: c.id, name: c.name, status, online,
        detail: (part) => <>{(part || c.engines.length > 0) && <Does computer={c} state={part && !online ? status : undefined} />}{work(c.id)}</>,
        ...(adds && !offline && { leave: (device) => <Leave computer={c} device={device} busy={busy} />, remove: () => run({ type: "computer.remove", computer: c.id }).then(Boolean) }),
      }
    }),
    ...(adds && { add: (show: (id: string) => void) => <AddPc show={show} /> }),
  }
}

/** `state` says why it isn't coding now, where the page is about more than that. */
function Does({ computer, state }: { computer: Computer; state?: string }) {
  return (
    <Group title="What it does">
      <Row label={computer.engines.length ? "Coding with " + computer.engines.map((e) => engineNames[e] ?? e).join(" and ") : "Coding"} hint={state}>
        {computer.engines.length > 0 && <span className="shrink-0 text-small text-muted-foreground tabular">{computer.parallel === 1 ? "1 task at a time" : "Up to " + computer.parallel + " tasks at once"}</span>}
      </Row>
    </Group>
  )
}

/** Takes the computer away, or on a `device` that has Remy too, only its coding. */
function Leave({ computer, device, busy }: { computer: Computer; device?: string; busy: number }) {
  const run = useRun()
  const [ask, setAsk] = useState(false)
  const [removing, setRemoving] = useState(false)
  const remove = async () => { setRemoving(true); if (!(await run({ type: "computer.remove", computer: computer.id }))) { setRemoving(false); setAsk(false) } }
  const since = new Date(computer.added_at).toLocaleDateString("en-US", { month: "long", day: "numeric" })
  const words = device ? { label: "Codes since " + since, ask: `Stop coding on ${device}?`, open: "Stop coding…", yes: "Stop coding", doing: "Stopping…" } : { label: "Added " + since, ask: `Remove ${computer.name}?`, open: "Remove…", yes: "Remove", doing: "Removing…" }
  return (
    <Row label={ask ? words.ask : words.label} hint={ask && busy ? (busy === 1 ? "The task it is working on stops." : `The ${busy} tasks it is working on stop.`) : undefined}>
      {ask ? (
        <div className="flex gap-1.5">
          <Button size="xs" variant="ghost" disabled={removing} className="rounded-full px-2.5" onClick={() => setAsk(false)}>Cancel</Button>
          <Button size="xs" variant="destructive" disabled={removing} className="rounded-full px-3 active:scale-[0.97]" onClick={remove}>{removing ? words.doing : words.yes}</Button>
        </div>
      ) : <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => setAsk(true)}>{words.open}</Button>}
    </Row>
  )
}

/** The code he types on the PC, renewed while this is on screen, and the PC itself once it has joined. */
function AddPc({ show }: { show: (id: string) => void }) {
  const { source } = useStore()
  const { computers } = useWork()
  const [before] = useState(() => new Set(computers.map((c) => c.id)))
  const joined = computers.find((c) => !before.has(c.id))?.id
  const opened = useEffectEvent(show)
  useEffect(() => { if (joined) opened(joined) }, [joined])

  const [invite, setInvite] = useState<Invite>()
  const [error, setError] = useState("")
  const [left, setLeft] = useState(0)
  const asking = useRef(false)
  const renew = async () => {
    if (asking.current) return
    asking.current = true
    setError("")
    try {
      const made = await source.invite!()
      setInvite(made)
      setLeft(made.until - Date.now())
    } catch (reason) {
      setInvite(undefined)
      setError(reason instanceof Error ? reason.message : "Couldn’t make a code. Try again.")
    } finally { asking.current = false }
  }
  const tick = useEffectEvent(() => {
    if (!invite) return
    const now = invite.until - Date.now()
    if (now > 0) setLeft(now)
    else if (!document.hidden) void renew()
  })
  const start = useEffectEvent(renew)
  useEffect(() => {
    void start()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [])

  const seconds = Math.max(0, Math.ceil(left / 1000))
  return (
    <Group title="A PC that only codes">
      {error ? <Row label={error}><Button size="xs" variant="ghost" className="shrink-0 rounded-full px-2.5" onClick={() => void renew()}><RotateCw /> Try again</Button></Row> : <>
        <Step n={1}><p className="text-[13px]">On the PC, open Start, type <b className="font-semibold">PowerShell</b> and press Enter</p></Step>
        <Step n={2}>
          <p className="text-[13px]">Type this and press Enter</p>
          {invite ? <Command text={invite.command} /> : <Skeleton className="mt-2 h-9 w-full rounded-[10px]" />}
        </Step>
        <Step n={3}>
          <p className="text-[13px]">Type this code when it asks</p>
          <div className="mt-1.5 flex min-h-8 flex-wrap items-baseline gap-x-3">
            {invite ? <>
              <span className="font-mono text-[20px] font-semibold tracking-[0.08em] whitespace-nowrap select-all">{invite.code}</span>
              <span className="text-small text-muted-foreground tabular" role="timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} left</span>
            </> : <Skeleton className="h-6 w-56 self-center" />}
          </div>
        </Step>
        <p role="status" className="px-3.5 py-3 text-small text-muted-foreground"><ShimmerText>Waiting for the PC</ShimmerText></p>
      </>}
    </Group>
  )
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return <div className="flex gap-3 px-3.5 py-3"><span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-full bg-foreground/8 text-meta font-medium tabular">{n}</span><div className="min-w-0 flex-1">{children}</div></div>
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <div className="mt-2 flex items-center gap-2 rounded-[10px] bg-foreground/5 py-1.5 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 font-mono text-[13px] break-all select-all">{text}</code>
      <Button size="icon-xs" variant="ghost" aria-label={copied ? "Copied" : "Copy"} onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {})} className="shrink-0 rounded-full text-muted-foreground">{copied ? <Check /> : <Copy />}</Button>
    </div>
  )
}
