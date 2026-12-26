import { Fragment, memo, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type Ref } from "react"
import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { ArrowDown, Ellipsis, Keyboard, Mic, Square } from "lucide-react"
import { toast } from "sonner"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { ConfirmCard } from "@/components/cards"
import { Composer } from "@/components/composer"
import { LiveCalls } from "@/components/live-calls"
import { AppIcon } from "@/components/app-icon"
import { AppLogo } from "@/components/app-logo"
import { RemyCharacter } from "@/components/remy-character"
import { RemyMark } from "@/components/remy-mark"
import { useCharacterState } from "@/components/status-line"
import { InlineError } from "@/components/inline-error"
import { SourceChips } from "@/components/source-chips"
import { AskAgain } from "@/components/ask-again"
import { ConnectHere } from "@/components/connect-here"
import { Prose } from "@/components/prose"
import { StuckRunActions } from "@/components/cards"
import { actionWords } from "@/lib/tool-words"
import type { Run, Turn } from "@/bridge/types"
import { codeClient } from "@/bridge/code"
import { UseInCode } from "./code-chat"
import { clock, dayLabel } from "@/lib/format"
import { spring, useClient, useRemyState } from "@/state"

/** What Remy is doing about a question, where its answer will appear. */
function Working({ run, named }: { run: Run; named: boolean }) {
  const client = useClient()
  const { errors, writing } = useRemyState()
  const target = `run-${run.id}`
  return (
    <motion.li initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring} aria-label="Remy is working" className="flex gap-2.5">
      <RemyCharacter state={run.stuck ? "error" : "thinking"} size={22} className="shrink-0" />
      <div className="min-w-0 flex-1 text-body leading-[22px]">
        {named && <p className="truncate font-medium" title={run.title}>{run.title}</p>}
        {run.steps?.map((step, i) => <p key={i} className="text-muted-foreground wrap-anywhere">{step}</p>)}
        {run.partial && <div className="mt-px mb-1.5" inert><Prose text={run.partial} /></div>}
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 wrap-anywhere" aria-live="polite">{run.stuck ?? <TextShimmer as="span" duration={1.6}>{run.step ?? (run.partial ? "Writing" : "Thinking")}</TextShimmer>}</p>
          {!run.stuck && <Button size="xs" variant="outline" disabled={writing[target]} onClick={() => void client.stopRun(run.id)} className="shrink-0 rounded-full"><Square className="size-2.5 fill-current" /> Stop</Button>}
        </div>
        {run.stuck && <StuckRunActions run={run} className="" />}
        <InlineError message={errors[target]} onRetry={() => client.stopRun(run.id)} onDismiss={() => client.clearError(target)} />
      </div>
    </motion.li>
  )
}

/** What Remy did for an answer, each thing once. */
function Actions({ actions = [] }: { actions?: Turn["actions"] }) {
  const { apps } = useRemyState()
  const said = new Map(actions.map(({ app, summary }) => { const { text, ...plain } = actionWords(summary); return [text, app ?? plain.app] }))
  if (!said.size) return null
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {[...said].map(([text, app]) => {
        const connected = apps.find((one) => one.name === app)
        return (
          <span key={text} className="inline-flex items-center gap-1.5 rounded-full border bg-card py-0.5 pr-2.5 pl-0.5 text-small text-muted-foreground">
            {connected?.logo ? <span className="grid size-5 place-items-center"><AppLogo src={connected.logo} name={connected.name} className="size-3.5" /></span> : <AppIcon app={app ?? "Remy"} className="size-5 rounded-full" />}
            {text}
          </span>
        )
      })}
    </div>
  )
}

/** One message. It stays as it is while the answer after it is being written. */
const Message = memo(function Message({ turn, turns, at, found, enters, connect, openCode }: { turn: Turn; turns: Turn[]; at?: Ref<HTMLLIElement>; found: boolean; enters: boolean; connect: boolean; openCode?: () => void }) {
  return (
    <motion.li ref={at} data-chat-match={found || undefined} initial={enters ? { opacity: 0, y: 8 } : false} animate={{ opacity: 1, y: 0 }} transition={spring}>
      {turn.who === "you" ? (
        <div className="flex flex-col items-end">
          <p className="max-w-[78%] rounded-[18px] rounded-br-md bg-secondary px-3.5 py-2 text-body leading-[19px] whitespace-pre-wrap text-pretty wrap-anywhere">{turn.text}</p>
          <p className="mt-1 flex items-center gap-1 pr-1 text-small text-faint">
            {turn.via === "voice" ? <Mic className="size-3" /> : <Keyboard className="size-3" />}
            {turn.via === "voice" ? "Said" : "Typed"} · <span className="tabular">{clock(turn.at)}</span>
            {openCode && <UseInCode text={turn.text} openCode={openCode} />}
          </p>
        </div>
      ) : (
        <div className="flex gap-2.5">
          <RemyMark size={22} blink={false} className="mt-px shrink-0" />
          <div className="min-w-0 flex-1">
            <Prose text={turn.markdown ?? turn.text} />
            <SourceChips sources={turn.sources} className="mt-2" />
            {openCode && <UseInCode text={turn.text} openCode={openCode} />}
            <Actions actions={turn.actions} />
            <AskAgain turn={turn} turns={turns} />
            {connect && <ConnectHere turn={turn} asked={turns.filter((one) => one.who === "you" && one.conversation === turn.conversation).at(-1)?.text} />}
          </div>
        </div>
      )}
    </motion.li>
  )
})

function useChatScroll(turns: Turn[], loadingHistory: boolean, progress: string, waiting: number, standby: boolean, target?: { id: string }) {
  const client = useClient()
  const scroller = useRef<HTMLDivElement>(null)
  const firstMessage = useRef<HTMLLIElement>(null)
  const anchor = useRef<{ message: HTMLLIElement; top: number } | null>(null)
  const [following, setFollowing] = useState(true)
  const last = turns.at(-1)
  const latest = () => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
    setFollowing(true)
  }

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !anchor.current || loadingHistory) return
    const { message, top } = anchor.current
    if (el.contains(message)) el.scrollTop += message.offsetTop - top
    anchor.current = null
  }, [turns, loadingHistory])

  const followLatest = useEffectEvent(() => {
    if (following && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
  })
  useLayoutEffect(() => { followLatest() }, [last, progress, waiting, standby])
  useEffect(() => {
    const resized = new ResizeObserver(() => followLatest())
    if (scroller.current) resized.observe(scroller.current)
    return () => resized.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!target) return
    anchor.current = null
    scroller.current?.querySelector("[data-chat-match]")?.scrollIntoView({ block: "center" })
  }, [target])

  const earlier = () => {
    const message = firstMessage.current
    if (message) anchor.current = { message, top: message.offsetTop }
    client.loadEarlier()
  }

  return { scroller, firstMessage, following, setFollowing, earlier, latest }
}

export function Chat({ openCode, target }: { openCode?: () => void; target?: { id: string } } = {}) {
  const client = useClient()
  const { turns, runs, moreHistory, loadingHistory, loaded, voice, errors, connection, writing, settings, confirms } = useRemyState()
  const working = runs.filter((run) => run.state === "running").reverse()
  const empty = !turns.length && !working.length
  const progress = working.map((run) => run.id + (run.steps?.length ?? 0) + (run.stuck ?? run.step ?? "") + (run.partial?.length ?? 0)).join()
  const waiting = settings?.talk ? confirms : []
  const character = useCharacterState()
  const { scroller, firstMessage, following, setFollowing, earlier, latest } = useChatScroll(turns, loadingHistory, progress, waiting.length, voice.state === "standby", target)
  const [doomed, setDoomed] = useState<string | null>(null)
  const sections = new Set<string>()
  const remove = async () => {
    if (!doomed) return
    const result = await client.write({ type: "history.delete", conversation: doomed }, "chat-delete", "history.deleted")
    if (result?.turns.length) toast.success("Conversation deleted")
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]" onScroll={({ currentTarget: el }) => {
        setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight <= 48)
      }}>
        <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-6">
          {empty && connection === "offline" ? (
            <div className="py-24 text-center text-body text-muted-foreground">Offline</div>
          ) : !loaded.history && empty ? (
            !errors["load-history"] && (
              <div className="space-y-5 py-4">
                <Skeleton className="ml-auto h-9 w-56 rounded-2xl" />
                <Skeleton className="h-12 w-96" />
                <Skeleton className="ml-auto h-9 w-40 rounded-2xl" />
                <Skeleton className="h-8 w-72" />
              </div>
            )
          ) : empty ? (
            <div className="flex flex-col items-center py-24 text-center">
              <RemyCharacter state={character} level={voice.level} size={52} />
              <p className="mt-4 text-body text-muted-foreground">No messages yet</p>
            </div>
          ) : (
            <>
              {loaded.history && turns.length > 0 && <div className="flex h-10 items-center justify-center">
                {moreHistory ? (
                  <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={earlier} disabled={loadingHistory}>
                    {loadingHistory ? <TextShimmer as="span" duration={1.4}>Loading earlier</TextShimmer> : "Load earlier"}
                  </Button>
                ) : (
                  <span className="text-small text-faint">Start of your history</span>
                )}
              </div>}
              <ol className="space-y-4">
                {turns.map((turn, i) => {
                  const newDay = i === 0 || dayLabel(turns[i - 1].at) !== dayLabel(turn.at)
                  const newConversation = i === 0 || turns[i - 1].conversation !== turn.conversation
                  const continued = sections.has(turn.conversation)
                  sections.add(turn.conversation)
                  return (
                    <Fragment key={turn.id}>
                      {newConversation && (
                        <li className="flex items-center justify-center gap-1 pt-2 pb-1 text-small font-medium text-faint">
                          <span>{newDay ? `${dayLabel(turn.at)} · ` : ""}{clock(turn.at)}{turn.conversation.startsWith("mac-local-") ? " · This session" : continued ? " · Continued" : ""}</span>
                          {!continued && <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button size="icon-xs" variant="ghost" aria-label="Conversation options" className="size-5 rounded-full text-faint"><Ellipsis /></Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="center">
                              <DropdownMenuItem variant="destructive" onSelect={() => setDoomed(turn.conversation)}>Delete this conversation</DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>}
                        </li>
                      )}
                      <Message turn={turn} turns={turns} at={i === 0 ? firstMessage : undefined} found={target?.id === turn.id} enters={loaded.history} connect={i === turns.length - 1 && !working.length} openCode={codeClient.connected() ? openCode : undefined} />
                    </Fragment>
                  )
                })}
                {working.map((run) => <Working key={run.id} run={run} named={working.length > 1 || !turns.length} />)}
                <AnimatePresence initial={false}>
                  {voice.state === "thinking" && !working.length && (
                    <motion.li key="thinking" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.12 } }} transition={spring} className="flex items-center gap-2.5">
                      <RemyCharacter state="thinking" size={22} />
                      <TextShimmer as="span" duration={1.6} className="text-body">Thinking</TextShimmer>
                    </motion.li>
                  )}
                </AnimatePresence>
              </ol>
            </>
          )}
          {connection !== "offline" && <InlineError message={errors["load-history"]} onRetry={() => client.loadHistory()} />}
          {connection !== "offline" && <InlineError message={errors["load-earlier"]} onRetry={earlier} />}
          <InlineError message={loaded.history ? errors.global : undefined} onDismiss={() => client.clearError("global")} />
          <InlineError message={errors["chat-delete"]} onDismiss={() => client.clearError("chat-delete")} />
        </div>
      </div>
      {!following && (
        <Button size="sm" variant="outline" className="mt-1 self-center rounded-full shadow-sm" onClick={latest}>
          <ArrowDown /> Jump to latest
        </Button>
      )}
      <div className="mx-auto max-h-1/2 w-full max-w-[680px] shrink-0 overflow-y-auto px-8 empty:hidden"><LiveCalls view="chat" /></div>
      <div className="mx-auto w-full max-w-[680px] px-8 pt-1 pb-5">
        {waiting.length > 0 && <div className="mb-2 space-y-2 px-1">{waiting.map((confirm) => <ConfirmCard key={confirm.id} confirm={confirm} />)}</div>}
        <Composer autoFocus onSend={latest} />
      </div>
      <AlertDialog open={doomed !== null} onOpenChange={(open) => !open && setDoomed(null)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this conversation?</AlertDialogTitle>
            <AlertDialogDescription>{doomed?.startsWith("mac-local-") ? "This conversation is only on this Mac." : "Deletes all saved messages in this conversation and what Remy learned from them. Session-only messages stay."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={writing["chat-delete"]} onClick={remove}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
