import { useEffect, useEffectEvent, useState, type ReactNode } from "react"
import { Check, Copy, RotateCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ago } from "@/lib/format"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import type { Computers } from "@/views/devices"
import { Group, Row } from "@/views/settings"
import { live, type Computer } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { stateWords, useMinute } from "./bits"

const engineNames: Record<string, string> = { codex: "Codex", claude: "Claude" }

/** The computers that do coding work, for the Devices list, where the brain offers them. `work` is what one is doing. */
export function useComputers(work: (id: string) => ReactNode): Computers | undefined {
  const { computers, threads, offline, adds } = useWork()
  const now = useMinute()
  const run = useRun()
  if (!adds) return undefined
  const ready = adds === "now" && !offline
  return {
    ready,
    list: computers.map((c) => {
      const mine = threads.filter((t) => t.runner_id === c.id && live(t.state)), busy = mine.length
      const working = mine.filter((t) => t.state === "running").length, waits = mine.some((t) => t.state === "needs_you") ? "needs_you" : "queued"
      const status = offline ? "Can't check" : !c.engines.length ? "Setting up" : !c.online ? "Offline" + (c.seen_at ? " · " + ago(c.seen_at, now) : "") : working ? working + " working" : busy ? stateWords[waits] : "Ready to code"
      const online = !offline && c.online
      return {
        id: c.id, name: c.name, nickname: c.nickname, pc: c.kind === "pc", status, online, reportedOnline: c.online,
        detail: (part) => <>{(part || c.engines.length > 0) && <Does computer={c} state={part && !online ? status : undefined} />}{work(c.id)}</>,
        ...(ready && { leave: (name, paired) => <Leave computer={c} name={name} paired={paired} busy={busy} />, remove: () => run({ type: "computer.remove", computer: c.id }).then(Boolean) }),
      }
    }),
    add: (show) => <AddPc show={show} />,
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
function Leave({ computer, name, paired, busy }: { computer: Computer; name: string; paired: boolean; busy: number }) {
  const run = useRun()
  const [ask, setAsk] = useState(false)
  const [removing, setRemoving] = useState(false)
  const remove = async () => { setRemoving(true); if (!(await run({ type: "computer.remove", computer: computer.id }))) { setRemoving(false); setAsk(false) } }
  const since = new Date(computer.added_at).toLocaleDateString("en-US", { month: "long", day: "numeric" })
  const words = paired ? { label: "Codes since " + since, ask: `Stop coding on ${name}?`, open: "Stop coding…", yes: "Stop coding", doing: "Stopping…" } : { label: "Added " + since, ask: `Remove ${name}?`, open: "Remove…", yes: "Remove", doing: "Removing…" }
  return (
    <Row label={ask ? words.ask : words.label} hint={ask && busy ? (busy === 1 ? "The task it is working on stops." : `The ${busy} tasks it is working on stop.`) : undefined}>
      {ask ? (
        <div className="flex gap-1.5">
          <Button size="xs" variant="ghost" disabled={removing} className="rounded-full px-2.5" onClick={() => setAsk(false)}>Cancel</Button>
          <Button size="xs" variant="destructive" disabled={removing} className="rounded-full px-3" onClick={remove}>{removing ? words.doing : words.yes}</Button>
        </div>
      ) : <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => setAsk(true)}>{words.open}</Button>}
    </Row>
  )
}

/** The code he types on the PC, renewed while this is on screen, and the PC itself once it has joined. */
function AddPc({ show }: { show: (id: string) => void }) {
  const { source } = useStore()
  const { adds, offline, invite, joined } = useWork()
  const [before] = useState(joined)
  const mine = joined === before ? undefined : joined
  const opened = useEffectEvent(show)
  useEffect(() => { if (mine) opened(mine) }, [mine])

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    // Codes are few, so none is made for a window he doesn't see.
    const tick = () => { if (!document.hidden) setNow(Date.now()) }
    tick()
    const timer = setInterval(tick, 1000)
    document.addEventListener("visibilitychange", tick)
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick) }
  }, [])
  const ready = adds === "now" && !offline && !mine
  // While the connection is away only a code he is already typing stays: any other may have been used since.
  const [typing, setTyping] = useState("")
  useEffect(() => { if (ready && invite) setTyping(invite.code) }, [ready, invite])
  useEffect(() => () => setTyping(""), [])
  const left = invite && (ready || typing === invite.code) ? invite.until - now : 0
  const code = left > 0 ? invite : undefined

  const [error, setError] = useState("")
  const renew = async (another?: boolean) => {
    setError("")
    try { await source.invite!(another) } catch (reason) { setError(reason instanceof Error ? reason.message : "Couldn’t make a code. Try again.") }
  }
  const over = !code
  const start = useEffectEvent(() => void renew())
  useEffect(() => { if (ready && over) start() }, [ready, over])
  useEffect(() => { if (ready) start() }, [ready])

  const seconds = Math.max(0, Math.ceil(Math.min(left, 600_000) / 1000))
  return (
    <Group title="A PC that only codes">
      {error && !code ? <Row label={error}><Button size="xs" variant="ghost" className="shrink-0 rounded-full px-2.5" onClick={() => void renew()}><RotateCw /> Try again</Button></Row> : <>
        <Step n={1}><p className="text-body">On the PC, open Start, type <b className="font-semibold">PowerShell</b> and press Enter</p></Step>
        <Step n={2}>
          <p className="text-body">Type this and press Enter</p>
          {code ? <Command text={code.command} /> : <Skeleton className="mt-2 h-9 w-full rounded-[10px]" />}
        </Step>
        <Step n={3}>
          <p className="text-body">Type this code when it asks</p>
          <div className="mt-1.5 flex min-h-8 flex-wrap items-baseline gap-x-3">
            {code ? <>
              <span className="font-mono text-[20px] font-semibold tracking-[0.08em] whitespace-nowrap select-all">{code.code}</span>
              <span className="text-small text-muted-foreground tabular" role="timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} left</span>
              <Button size="xs" variant="ghost" disabled={!ready} className="ml-auto rounded-full px-2.5 text-muted-foreground" onClick={() => void renew(true)}>New code</Button>
            </> : <Skeleton className="h-6 w-56 self-center" />}
          </div>
        </Step>
        <p role="status" className="px-3.5 py-3 text-small text-muted-foreground"><ShimmerText>Waiting for the PC</ShimmerText></p>
      </>}
    </Group>
  )
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return <div className="flex gap-3 px-3.5 py-3"><span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-full bg-foreground/8 text-small font-medium tabular">{n}</span><div className="min-w-0 flex-1">{children}</div></div>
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
      <code className="min-w-0 flex-1 font-mono text-body break-all select-all">{text}</code>
      <Button size="icon-xs" variant="ghost" aria-label={copied ? "Copied" : "Copy"} onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {})} className="shrink-0 rounded-full text-muted-foreground">{copied ? <Check /> : <Copy />}</Button>
    </div>
  )
}
