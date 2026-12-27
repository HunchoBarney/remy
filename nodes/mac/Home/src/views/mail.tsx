import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { ConversationList } from "@/components/mail/list"
import { KeysCard } from "@/components/mail/keys-card"
import { LabelCard } from "@/components/mail/label-card"
import { Overview } from "@/components/mail/overview"
import { change, pick, putAway, star, step, targets, toList, undo, unread } from "@/components/mail/actions"
import { useDesk, useMail } from "@/components/mail/use-mail"
import { Button } from "@/components/ui/button"
import { retryableLazy, ViewBoundary } from "@/components/view-boundary"
import type { MailDesk } from "@/bridge/mail"
import { type MailHandOff, type MailRow, type MailThread, takeMailIntent, useMailIntent } from "@/lib/mail"
import { setMailRoom, useMailFolders } from "@/lib/mail-folders"
import { mailKey } from "@/lib/mail-rows"
import { onResize } from "@/lib/on-resize"
import { useClient, useRemyState } from "@/state"

import { MailSide } from "@/components/mail/side"

export { MailSide }
export { useMailContext } from "@/lib/mail-context"
export { useMailFolders } from "@/lib/mail-folders"

const loadReader = () => import("@/components/mail/reader")
const Reader = retryableLazy(loadReader)
const loadCard = () => import("@/components/mail/writer-card")
const WriterCard = lazy(loadCard)

/** Two panes need this much room; with less, the open conversation takes the list's place. */
const TWO_PANES = 700
const BLOCKED = "input, textarea, select, [contenteditable=true], [role=dialog], [role=alertdialog], [role=menu]"

let desk: MailDesk | undefined

/** Puts Remy's words in the reply under the open conversation, opening one if he hasn't. Nothing is sent, and what he had typed is one press away. */
export function setMailDraft(id: string, text: string): boolean {
  const open = desk?.snapshot().open
  if (!desk || open?.id !== id) return false
  const { thread } = desk.threadOf(open)
  const key = desk.replyIn(open)?.key ?? (thread && desk.answer(thread, "reply"))
  if (!key) return false
  desk.fill(key, text)
  return true
}

/** Begins an answer, or goes on with the one that's there: either way the next keys are its words. */
function answer(desk: MailDesk, thread: MailThread, kind: "reply" | "all") {
  const key = desk.answer(thread, kind)
  const words = key && document.querySelector<HTMLTextAreaElement>(`[data-mail-writer="${key}"] textarea`)
  if (!words) return
  words.focus()
  words.setSelectionRange(words.value.length, words.value.length)
}

/** In a narrow window the conversation has the list's place, and the search with it. */
function search(desk: MailDesk) {
  flushSync(() => toList(desk))
  document.querySelector<HTMLInputElement>("[data-mail-search]")?.focus()
}

function useKeys(desk: MailDesk, onLabel: () => void, onKeys: () => void) {
  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element | null)?.closest?.(BLOCKED) || document.querySelector("[role=dialog], [role=alertdialog], [role=menu]")) return
      const { open, cursor, selected, search: words, list, aside } = desk.snapshot()
      const thread = open && desk.threadOf(open).thread
      const at = aside ? undefined : open ? mailKey(open) : cursor
      const listed = (run: () => void) => aside ? undefined : run
      /** A key that acts on the open conversation, so he has turned to it. With others picked it acts on those. */
      const his = (run: () => void) => () => { if (!selected.size) desk.touch(); run() }
      const act: Record<string, (() => void) | undefined> = {
        j: listed(() => step(desk, 1)), ArrowDown: listed(() => step(desk, 1)), k: listed(() => step(desk, -1)), ArrowUp: listed(() => step(desk, -1)),
        Enter: listed(() => { const row = cursor ? desk.row(cursor) : list.rows[0]; if (row) desk.go(row) }),
        Escape: () => { if (selected.size) desk.select([]); else if (open) desk.go(undefined); else if (aside) desk.open(list.view, desk.snapshot().mailbox, list.sorted); else if (words) desk.search("") },
        e: his(() => putAway(desk)), "#": his(() => change(desk, "trash")), "!": his(() => change(desk, "spam")), s: his(() => star(desk)), U: his(() => unread(desk)), l: his(() => { if (targets(desk).length) onLabel() }),
        r: thread && (() => { desk.touch(); answer(desk, thread, "reply") }), a: thread && (() => { desk.touch(); answer(desk, thread, "all") }), f: thread && (() => { desk.touch(); desk.forward(thread) }),
        c: () => desk.write(), "/": () => search(desk), z: () => undo(desk),
        x: at === undefined ? undefined : () => pick(desk, at), X: at === undefined ? undefined : () => pick(desk, at, true), "?": onKeys,
      }
      act.o = act.Enter
      act.u = act.Escape
      if (e.key === "Enter" && (e.target as Element | null)?.closest?.("button, a")) return
      const run = act[e.key]
      if (!run) return
      e.preventDefault()
      run()
    }
    window.addEventListener("keydown", press)
    return () => window.removeEventListener("keydown", press)
  }, [desk, onLabel, onKeys])
}

/** New mail while he's looking: when he comes back to the window, and once a minute while it's in sight. */
function useFresh(desk: MailDesk) {
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    let at = Date.now()
    const read = () => { at = Date.now(); desk.refresh() }
    const watch = () => {
      clearInterval(timer)
      if (document.visibilityState === "visible") timer = setInterval(read, 60_000)
    }
    const back = () => { watch(); if (document.visibilityState === "visible" && Date.now() - at > 5_000) read() }
    watch()
    window.addEventListener("focus", back)
    document.addEventListener("visibilitychange", back)
    return () => { clearInterval(timer); window.removeEventListener("focus", back); document.removeEventListener("visibilitychange", back) }
  }, [desk])
}

function Connect() {
  const client = useClient()
  const { connectingApps } = useRemyState()
  const phase = connectingApps.gmail?.phase
  return <div className="grid h-full place-items-center pb-[12vh]"><Button className="rounded-full px-4" disabled={phase === "opening"} onClick={() => client.connectApp("gmail")}>Connect Gmail</Button></div>
}

function Desk({ folders, ...handOff }: MailHandOff & { folders?: boolean }) {
  const desk = useDesk()
  const open = useMail((state) => state.open)
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  const [wide, setWide] = useState(true)
  const [labelling, setLabelling] = useState<MailRow[]>()
  const [keys, setKeys] = useState(false)
  const label = useRef(() => setLabelling(targets(desk))).current
  const showKeys = useRef(() => setKeys(true)).current
  const writing = useMail((state) => Object.values(state.composers).some((one) => one.card))
  const card = useRef(false)
  card.current ||= writing
  useKeys(desk, label, showKeys)
  useFresh(desk)

  useLayoutEffect(() => {
    if (!box) return
    return onResize(box, () => setWide(box.clientWidth >= TWO_PANES))
  }, [box])

  useEffect(() => {
    const load = () => { void loadReader().catch(() => {}); void loadCard().catch(() => {}) }
    if (!window.requestIdleCallback) { const timer = setTimeout(load, 200); return () => clearTimeout(timer) }
    const idle = window.requestIdleCallback(load, { timeout: 1_000 })
    return () => window.cancelIdleCallback(idle)
  }, [])

  // In the list's place, nothing shows what he had picked there, so no key may act on it.
  useLayoutEffect(() => { if (!wide && open && desk.snapshot().selected.size) desk.select([]) }, [desk, wide, open])

  const first = useMail((_, desk) => { const opens = desk.opens(); return opens && (opens.row ? mailKey(opens.row) : "") })
  useEffect(() => {
    // Asked of the page itself, as `wide` is a guess until it has been measured.
    const row = wide && first && box && box.clientWidth >= TWO_PANES ? desk.opens()?.row : undefined
    if (row) desk.go(row, undefined, true)
  }, [desk, wide, first, box])

  const reader = open && <ViewBoundary key="reader"><Suspense fallback={<div className="flex-1" />}><Reader narrow={!wide} onLabel={label} {...handOff} /></Suspense></ViewBoundary>
  return (
    <div ref={setBox} className="flex h-full min-h-0 gap-2 px-2 pt-1">
      {(wide || !open) && <div className={wide ? "flex min-h-0 w-[clamp(288px,37%,400px)] shrink-0 flex-col" : "flex min-h-0 min-w-0 flex-1 flex-col"}><ConversationList onLabel={label} folders={folders} /></div>}
      {(wide || open) && <div className="flex min-h-0 min-w-0 flex-1 flex-col">{reader || first === undefined && <div className="min-h-0 flex-1 overflow-y-auto pt-10"><Overview /></div>}</div>}
      {card.current && <Suspense><WriterCard /></Suspense>}
      {labelling && <LabelCard rows={labelling} onClose={() => setLabelling(undefined)} />}
      {keys && <KeysCard onClose={() => setKeys(false)} />}
    </div>
  )
}

const FOLDERS_WIDTH = 232

/** Mail as one area of Home: its folders and the mail itself. */
export function MailPage() {
  const page = useRef<HTMLDivElement>(null)
  const shown = useMailFolders()
  const none = useMail((state) => state.accounts?.length === 0)
  const folders = shown && !none
  useLayoutEffect(() => {
    const el = page.current!
    return onResize(el, () => setMailRoom(el.clientWidth >= FOLDERS_WIDTH + TWO_PANES))
  }, [])
  return (
    <div ref={page} className="flex h-full min-h-0">
      {folders && <div className="shrink-0" style={{ width: FOLDERS_WIDTH }}><MailSide /></div>}
      <div className="min-w-0 flex-1"><MailView /></div>
    </div>
  )
}

/** His mail: the list, and beside it the conversation he's reading. With `Hand`, a conversation can be handed on as work. `folders`: whether the app around it has them on screen. */
export function MailView(props: MailHandOff & { folders?: boolean }) {
  const mail = useDesk()
  const on = useMail((state) => state.on)
  const accounts = useMail((state) => state.accounts)
  const trouble = useMail((state) => state.accountsError)
  const online = useMail((state) => state.online)
  const intent = useMailIntent()
  useEffect(() => {
    desk = mail
    return () => { if (desk === mail) desk = undefined }
  }, [mail])
  useEffect(() => {
    if (!intent || !on || (intent.kind === "compose" && !accounts?.length)) return
    if (intent.kind === "open") mail.go({ account: intent.account, id: intent.thread })
    else if (intent.kind === "compose") mail.write(intent)
    takeMailIntent(intent)
  }, [intent, on, accounts, mail])
  if (!on) return null
  if (!accounts?.length && (trouble || !online)) return (
    <div role="status" className="flex h-full flex-col items-center justify-center gap-2 pb-[12vh] text-muted-foreground"><p>{online ? trouble : "Offline"}</p>{online && <Button size="sm" variant="outline" className="rounded-full" onClick={() => { void mail.accounts(true).catch(() => {}); mail.refresh() }}>Retry</Button>}</div>
  )
  if (accounts && !accounts.length) return <Connect />
  return <Desk {...props} />
}
