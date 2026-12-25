import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronDown, ChevronUp, Copy } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useShown } from "@/hooks/use-awake"
import { cn } from "@/lib/utils"
import type { Printed, Step, Thread } from "@/work/model"
import { useEntries, useStore, type WorkSource } from "@/work/store"
import { Since } from "./bits"
import { Follow } from "./code/goal/bits"
import { EACH_MS, endOf, Works } from "./steps"

/** How many answers are read before he asks for more. Each holds what dozens of commands printed, or a few long ones. */
const PARTS = 5
/** The most places marked at once, the newest. */
const FOUND = 1_000
/** `last`: it was read after the command ended. */
type Said = { text?: string; error?: string; last?: boolean }
interface Found { command: number; begin: number; n: number }
interface Finds { looks: string; shown: Step[]; whole: string; found: Found[]; by: Map<number, Found[]> }
const NOTHING: Finds = { looks: "", shown: [], whole: "", found: [], by: new Map() }
const keyOf = ({ id }: Step) => id!.run + ":" + id!.step

/** What the commands of a conversation printed, read from the newest back, and each second what those that go on print. */
class Log {
  steps?: Step[]
  readonly said = new Map<string, Said>()
  /** Why what a run printed can't be read now. */
  readonly away = new Map<string, string>()
  /** The runs whose output is still to read, the newest first, and where in the first of them. */
  private left?: string[]
  private below?: number
  /** The oldest command that was read. */
  private oldest?: string
  /** When each command that goes on was read last. */
  private asked = new Map<string, number>()
  /** The newest of it was read. */
  ready = false
  private busy = false
  private gone = false
  /** What was found last, until something changes. */
  private was?: Finds
  constructor(private source: WorkSource, private thread: string, private draw: () => void) {}

  private tell() {
    this.was = undefined
    this.draw()
  }

  /** The log as it was when it last changed, and the newest places in it that say `looks`, the oldest of them first. */
  find(looks: string): Finds {
    if (this.was?.looks === looks) return this.was
    const { shown } = this, texts = shown.map((step) => textOf(step, this.said.get(keyOf(step))))
    const found: Found[] = []
    if (looks) for (let command = texts.length - 1; command >= 0 && found.length < FOUND; command--) {
      const text = texts[command], low = text.toLowerCase()
      // Letters that grow when they are made small would move every mark after them.
      if (low.length !== text.length) continue
      for (let begin = low.lastIndexOf(looks); begin >= 0 && found.length < FOUND; begin = begin < looks.length ? -1 : low.lastIndexOf(looks, begin - looks.length)) found.push({ command, begin, n: 0 })
    }
    const by = new Map<number, Found[]>()
    for (const [n, one] of found.reverse().entries()) {
      one.n = n
      const there = by.get(one.command)
      if (there) there.push(one)
      else by.set(one.command, [one])
    }
    return this.was = { looks, shown, whole: texts.join("\n"), found, by }
  }

  end() { this.gone = true }

  /** The commands to show. Older ones come with `earlier`. */
  get shown(): Step[] {
    const { steps = [], oldest } = this
    return this.left?.length ? steps.slice(Math.max(0, steps.findIndex((step) => keyOf(step) === oldest))) : steps
  }
  get more() { return Boolean(this.left?.length) }

  async read() {
    const steps = await this.source.commands!(this.thread)
    if (this.gone) return
    this.steps = steps
    if (!this.left) {
      this.left = [...new Set(steps.flatMap((step) => (step.more ? [step.id!.run] : [])))].reverse()
      await this.earlier()
    } else this.tell()
  }

  earlier = async () => {
    if (this.busy) return
    this.busy = true
    for (let parts = 0; parts < PARTS && this.left!.length && !this.gone; parts++) {
      const run = this.left![0]
      const ended = new Set(this.steps!.flatMap((step) => (step.going === undefined ? [keyOf(step)] : [])))
      let next: number | undefined
      try {
        const part: { printed: Printed[]; next?: number } = await this.source.printed!(run, this.below)
        for (const { step, ...said } of part.printed) {
          const key = run + ":" + step
          this.said.set(key, { ...said, last: ended.has(key) })
          this.oldest = key
        }
        next = part.next
      } catch (error) { this.away.set(run, (error as Error).message) }
      this.below = next
      if (next === undefined) this.left!.shift()
    }
    this.busy = false
    this.ready = true
    if (!this.gone) this.tell()
  }

  /** Reads the commands that go on, each once a second, and those that ended since. Says whether any still goes on. */
  async follow(): Promise<boolean> {
    if (this.busy || !this.left) return true
    const open = this.shown.filter((step) => step.more && !this.said.get(keyOf(step))?.last && !this.away.has(step.id!.run))
    const now = performance.now(), due = open.filter((step) => step.going === undefined || now - (this.asked.get(keyOf(step)) ?? -EACH_MS) >= EACH_MS * 0.9)
    await Promise.all(due.map(async ({ id, going }) => {
      const key = id!.run + ":" + id!.step, was = this.said.get(key)?.text
      this.asked.set(key, now)
      const said: Said = await this.source.output!(id!).then((text) => ({ text }), (error: Error) => ({ text: was, error: error.message }))
      this.said.set(key, { ...said, last: going === undefined })
    }))
    if (due.length && !this.gone) this.tell()
    return open.some((step) => step.going !== undefined)
  }
}

const textOf = (step: Step, said?: Said) => ["$ " + (step.output ?? step.text), said?.text?.replace(/\n$/, "")].filter(Boolean).join("\n")

/** One command and what it printed. `found` is where the words he looks for are in it, `at` the place he is at. */
const Ran = memo(function Ran({ step, said, note, again, found = [], wide, at }: { step: Step; said?: Said; note?: string; /** Reads all of it once more, when what this printed couldn’t be read. */ again?: () => void; found?: Found[]; wide: number; at?: number }) {
  const text = textOf(step, said), end = endOf(step)
  const command = 2 + (step.output ?? step.text).length
  const here = useRef<HTMLElement>(null)
  const mine = found.find(({ n }) => n === at)
  useLayoutEffect(() => { here.current?.scrollIntoView({ block: "center" }) }, [mine?.begin])
  const marked = (from: number, to: number) => {
    let past = from
    const parts = found.filter(({ begin }) => begin >= from && begin < to).flatMap(({ begin, n }) => {
      const part = [text.slice(past, begin), <mark key={begin} ref={n === at ? here : undefined} className={cn("rounded-[2px] text-inherit", n === at ? "bg-event-yellow/70" : "bg-event-yellow/30")}>{text.slice(begin, begin + wide)}</mark>]
      past = begin + wide
      return part
    })
    return [...parts, text.slice(past, to)]
  }
  return (
    <div className="[content-visibility:auto] [contain-intrinsic-size:auto_60px]">
      <pre className="font-mono text-[12px] leading-[18px] whitespace-pre-wrap wrap-anywhere"><span className="font-medium">{marked(0, command)}</span><span className="text-foreground/75">{marked(command, text.length)}</span></pre>
      {step.going !== undefined && <p className="flex items-center gap-1.5 text-small text-muted-foreground"><Works />Running<Since from={step.going} /></p>}
      {(note || step.exit || step.failed) && <p className="text-small text-muted-foreground">{[note, step.exit || step.failed ? end : undefined].filter(Boolean).join(" · ")}{again && <> <Button size="xs" variant="ghost" onClick={again}>Try again</Button></>}</p>}
    </div>
  )
})

/** Every command an agent ran and what it printed, as one log he can search and copy. */
export function Commands({ thread }: { thread: Thread }) {
  const { source } = useStore()
  const lines = useEntries(thread.id)
  const [, draw] = useState(0)
  const [again, setAgain] = useState(0)
  const [failed, setFailed] = useState(false)
  const log = useRef<Log>(undefined)
  const seen = useShown()
  // A new command, or the end of one, is a change of the conversation.
  const loaded = lines !== undefined
  const reload = useCallback(() => setAgain((n) => n + 1), [])
  const makes = useCallback(() => new Log(source, thread.id, () => draw((n) => n + 1)), [source, thread.id])
  useEffect(() => {
    if (!loaded) return
    const made = log.current = makes()
    setFailed(false)
    return () => made.end()
  }, [makes, loaded, again])
  useEffect(() => {
    const now = log.current
    if (!now || !lines || !seen) return
    let gone = false, timer: ReturnType<typeof setTimeout> | undefined
    const follow = async () => { if (await now.follow() && !gone) timer = setTimeout(() => void follow(), EACH_MS) }
    now.read().then(() => { if (!gone) void follow() }, () => { if (!gone) setFailed(true) })
    return () => { gone = true; clearTimeout(timer) }
  }, [lines, makes, seen, again])

  const [words, setWords] = useState("")
  const [on, setOn] = useState<string>()
  const { steps, said, more } = log.current ?? {}
  const looks = words.toLowerCase()
  const { shown, whole, found, by } = log.current?.find(looks) ?? NOTHING
  // It begins at the newest place, and stays at a place when more is printed or older commands come in above.
  const placeOf = ({ command, begin }: Found) => keyOf(shown[command]) + ":" + begin
  const held = on === undefined ? -1 : found.findIndex((one) => placeOf(one) === on)
  const now = held < 0 ? Math.max(0, found.length - 1) : held
  if (held < 0 && found.length) setOn(placeOf(found[now]))
  const go = (by: number) => setOn(placeOf(found[(now + by + found.length) % found.length]))
  const box = useRef<HTMLInputElement>(null)
  if (failed) return <p className="text-body text-muted-foreground">Couldn’t load the commands. <Button size="xs" variant="ghost" onClick={reload}>Try again</Button></p>
  if (!steps || !log.current!.ready) return <div className="space-y-2"><Skeleton className="h-4 w-40" /><Skeleton className="h-24" /></div>
  if (!steps.length) return <p className="text-body text-muted-foreground">Nothing has run yet</p>
  const copies = more ? "Copy what’s loaded" : "Copy all"
  const away = [...new Set(log.current!.away.values())]
  let told: string | undefined
  return (
    <section aria-label="Commands" className="flex h-full min-h-64 flex-col" onKeyDown={(e) => { if (e.key === "f" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); box.current?.select() } }}>
      <div className="mb-2 flex shrink-0 items-center gap-1">
        <input ref={box} type="search" aria-label="Find in the commands" placeholder="Find" value={words} onChange={(e) => { setWords(e.target.value); setOn(undefined) }}
          onKeyDown={(e) => { if (e.key === "Enter" && found.length) { e.preventDefault(); go(e.shiftKey ? -1 : 1) } if (e.key === "Escape" && words) { e.stopPropagation(); setWords("") } }}
          className="h-7 min-w-0 flex-1 rounded-lg bg-foreground/[0.05] px-2.5 text-body outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50" />
        {looks && <><span role="status" className="shrink-0 px-1 text-small text-muted-foreground tabular">{found.length ? `${now + 1} of ${found.length}${found.length === FOUND ? "+" : ""}` : more ? "Not in what’s loaded" : "Not found"}</span>
          <Button size="icon-xs" variant="ghost" aria-label="Previous" title="Previous" disabled={!found.length} onClick={() => go(-1)}><ChevronUp /></Button>
          <Button size="icon-xs" variant="ghost" aria-label="Next" title="Next" disabled={!found.length} onClick={() => go(1)}><ChevronDown /></Button></>}
        <Button size="icon-xs" variant="ghost" aria-label={copies} title={copies} onClick={() => void navigator.clipboard?.writeText(whole).then(() => toast("Copied"), () => toast.error("Couldn’t copy that"))}><Copy /></Button>
      </div>
      {away.length > 0 && <p role="status" className="mb-2 shrink-0 text-small text-muted-foreground">{away.join(" ")} <Button size="xs" variant="ghost" onClick={reload}>Try again</Button></p>}
      <Follow label="Commands" stamp={looks ? "" : whole.length + ":" + shown.length} earlier={more ? log.current!.earlier : undefined}>
        <div className="space-y-2.5 select-text">
          {shown.map((step, i) => {
            const key = keyOf(step), it = said?.get(key)
            // The same reason under many commands in a row is said once.
            const why = !step.more ? "What this printed wasn’t kept" : it?.error, note = why === told ? undefined : why
            told = why
            return <Ran key={key} step={step} said={it} note={note} again={note && it?.error ? reload : undefined} found={by.get(i)} wide={looks.length} at={looks && found[now]?.command === i ? now : undefined} />
          })}
        </div>
      </Follow>
    </section>
  )
}
