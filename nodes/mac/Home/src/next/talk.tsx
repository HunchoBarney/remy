import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Mic, X } from "lucide-react"
import { toast } from "sonner"
import { useTalking } from "@/components/status-line"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { About } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { heardAt } from "./code/goal/goals"
import { usePlace, type Route } from "./route"

const doing = { listening: "Listening", thinking: "Thinking", speaking: "Speaking" }
/** The end of what he is saying, since the newest words are the ones to check. */
const newest = (words: string) => (words.length > 44 ? "…" + words.slice(-43).trimStart() : words)

/** Opens and closes the microphone, where the Mac and the brain both take speech. */
export function TalkButton() {
  const client = useClient()
  const { appOnly, settings, paused } = useRemyState()
  const talking = useTalking()
  if (!appOnly || !settings?.talk) return null
  const label = talking ? "Stop talking" : "Talk to Remy"
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} aria-pressed={talking} disabled={paused} onClick={() => client.send({ type: talking ? "voice.stop" : "voice.start" }, "composer")} className={cn("rounded-full", talking && "bg-coral text-white hover:bg-coral/85 hover:text-white dark:hover:bg-coral/85")}>
      <Mic />
    </Button>
  )
}

/** The Dock while it is open: its conversation, what it is about, and how it takes a new one. */
interface Beside { thread?: string; about?: About; take(thread: string): void }
let beside: Beside | undefined
const listeners = new Set<() => void>()
const put = (next?: Beside) => { beside = next; listeners.forEach((l) => l()) }
const listen = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** Whether the Dock is open on this conversation. */
export const inDock = (thread: string) => beside?.thread === thread

/** Tells speech and alerts what the Dock shows, for as long as it is open. */
export function useBeside(thread: string | undefined, about: About | undefined, take: (thread: string) => void) {
  const latest = useRef(take)
  useEffect(() => { latest.current = take })
  const key = JSON.stringify([thread, about])
  useEffect(() => { const [thread, about] = JSON.parse(key) as [string | null, About | null]; put({ thread: thread ?? undefined, about: about ?? undefined, take: (id) => latest.current(id) }) }, [key])
  useEffect(() => () => put(), [])
}

const SAID = "thr_said_"

/**
 * What he says goes to the conversation in front of him: the Dock's while it is open, else the page's, else a new one,
 * which then opens. "Hey Remy" with the window closed starts a new one too, since he isn't looking at the last.
 */
function useSpeech(route: Route) {
  const { source } = useStore()
  const work = useWork()
  const { threads, loading } = work
  const { appOnly, settings, voice } = useRemyState()
  const talking = useTalking()
  const page = usePlace(route)
  const here = page.area === "code" ? heardAt(work, page) : page.page === "chat" ? page.id : undefined
  const dock = useSyncExternalStore(listen, () => beside, () => beside)
  const [away, setAway] = useState(() => document.hidden)
  useEffect(() => {
    const look = () => { if (!document.hidden) setAway(false); else if (!talking) setAway(true) }
    look()
    document.addEventListener("visibilitychange", look)
    return () => document.removeEventListener("visibilitychange", look)
  }, [talking])

  // The conversation this talk began last, until it has opened here.
  const said = talking ? voice.said ?? [] : []
  const [opened, setOpened] = useState<string>()
  const begun = said.flatMap((request) => threads.find((thread) => thread.id === SAID + request) ?? []).at(-1)
  const next = begun?.id === opened ? undefined : begun

  const speaks = Boolean(appOnly && settings?.talk)
  // While the page loads in the middle of a talk, the brain knows better than the page where he is talking.
  const knows = !(loading && said.length)
  const to = JSON.stringify(next ? next.id : away ? null : dock ? dock.thread ?? dock.about ?? null : here ?? null)
  // Said again as the microphone opens and closes: the brain sends his next words to a conversation he started by voice, which may not have reached this page.
  useEffect(() => { if (speaks && knows) source.talk?.(JSON.parse(to)) }, [source, speaks, knows, to, talking])

  useEffect(() => {
    if (!next) return
    setOpened(next.id)
    setAway(false)
    if (dock) dock.take(next.id)
    else route.open(next)
  }, [next, dock, route])
}

/** The open microphone, in the bar or Search: what it is doing, his words as he says them, and the way to close it. */
export function useOpenMicrophone(route: Route) {
  useSpeech(route)
  const client = useClient()
  const { voice, errors } = useRemyState()
  const talking = useTalking()
  useEffect(() => {
    if (!errors.composer) return
    toast.error(errors.composer)
    client.clearError("composer")
  }, [client, errors.composer])
  const [closing, setClosing] = useState(false)
  useEffect(() => {
    if (!closing) return
    if (!talking || errors.composer) { setClosing(false); return }
    const retry = setTimeout(() => setClosing(false), 5_000)
    return () => clearTimeout(retry)
  }, [closing, talking, errors.composer])
  if (!talking || voice.state === "standby") return null
  const close = () => {
    setClosing(true)
    client.send({ type: "voice.stop" }, "composer")
  }
  return (
    <div role="group" aria-label="Microphone open" className="flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-coral pr-0.5 pl-2 text-small font-medium text-white">
      <Mic aria-hidden className="size-3.5 shrink-0" strokeWidth={2.25} />
      <span aria-live="polite" className="max-w-64 truncate max-[1000px]:sr-only">{newest(voice.partial.trim()) || doing[voice.state]}</span>
      <Button size="icon-xs" variant="ghost" aria-label="Close microphone" title="Close microphone" disabled={closing} onClick={close} className="rounded-full text-white hover:bg-white/20 hover:text-white"><X strokeWidth={2.5} /></Button>
    </div>
  )
}
