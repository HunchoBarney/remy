import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { AnimatePresence, motion, useReducedMotionConfig } from "motion/react"
import { Check, Tv as TvIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import type { Tv } from "@/bridge/types"
import { easeOut, useClient, useRemyState } from "@/state"
import { FireTvGuide } from "./fire-tv-guide"
import { InlineError } from "./inline-error"
import { PressRow } from "./press-row"

/** How long the check shows before setup finishes on its own. */
const BEAT_MS = 1400

const spoken = { connecting: "Connecting", needs_debugging: "Turn on ADB debugging on the TV", waiting_for_allow: "Allow this computer on the TV", connected: "Connected", failed: "Couldn't connect" } as const

/** Follows its content's height, so a step that grows or shrinks moves the edge instead of jumping. */
function Resize({ children }: { children: ReactNode }) {
  const reduce = Boolean(useReducedMotionConfig())
  const inner = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number | "auto">("auto")
  useLayoutEffect(() => {
    const el = inner.current
    if (!el) return
    const observer = new ResizeObserver(() => setHeight(el.offsetHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return (
    <motion.div initial={false} animate={{ height }} transition={reduce ? { duration: 0 } : { type: "spring", duration: 0.34, bounce: 0 }} className="-m-1 overflow-hidden">
      <div ref={inner} className="relative p-1">{children}</div>
    </motion.div>
  )
}

/** Finds a Fire TV and pairs with it, moving on by itself at every step. No chrome of its own: the Labs card and onboarding both wrap it. */
export function TVSetup({ onDone }: { onDone: () => void }) {
  const client = useClient()
  const { tv, errors } = useRemyState()
  const reduce = Boolean(useReducedMotionConfig())
  const field = useId()
  const [picked, setPicked] = useState<{ host: string; name?: string } | null>(null)
  const [address, setAddress] = useState("")
  const auto = useRef(true)
  const finish = useRef(onDone)
  finish.current = onDone

  useEffect(() => {
    client.scanTv()
    return () => client.cancelTv()
  }, [client])

  const pair = (t: { host: string; name?: string }) => {
    setPicked(t)
    client.pairTv(t.host, t.name)
  }
  const search = () => {
    auto.current = true
    client.scanTv()
  }

  const only = !tv.scanning && tv.found.length === 1 ? tv.found[0] : null
  useEffect(() => {
    if (!only || picked || !auto.current) return
    auto.current = false
    setPicked(only)
    client.pairTv(only.host, only.name)
  }, [only, picked, client])

  const pairing = picked && tv.pairing?.host === picked.host ? tv.pairing : null
  const state = !picked ? null : errors.tv ? "failed" : (pairing?.state ?? "connecting")
  useEffect(() => {
    if (state !== "connected") return
    const timer = setTimeout(() => finish.current(), BEAT_MS)
    return () => clearTimeout(timer)
  }, [state])

  const swap = { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: reduce ? 0.12 : 0.18, ease: easeOut } }
  const back = () => {
    auto.current = false
    client.cancelTv()
    setPicked(null)
  }

  return (
    <Resize>
      <AnimatePresence mode="popLayout" initial={false}>
        {!picked || !state ? (
          <motion.div key="pick" {...swap}>
            <InlineError message={errors.tv} onRetry={search} />
            {tv.found.length > 0 && (
              <ul aria-label="Fire TVs" className="-mx-3">
                <AnimatePresence initial={false}>
                  {tv.found.map((t: Tv) => (
                    <motion.li key={t.host} initial={{ opacity: 0, y: reduce ? 0 : 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: easeOut }}>
                      <PressRow label={`${t.name}, ${t.host}`} onPress={() => pair(t)} className="items-center py-2.5">
                        <TvIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-body">{t.name}</span>
                        <span className="text-small text-muted-foreground tabular">{t.host}</span>
                      </PressRow>
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
            )}
            {tv.scanning ? (
              <div className="flex items-center gap-3 py-2.5 text-body text-muted-foreground">
                <Spinner className="size-4" aria-label="Searching" />
                <span aria-hidden>Searching…</span>
              </div>
            ) : tv.found.length === 0 && !errors.tv && (
              <div className="flex items-center gap-3 py-1.5">
                <p className="flex-1 text-body text-muted-foreground" role="status">No Fire TV found</p>
                <Button size="sm" variant="outline" className="rounded-full px-3" onClick={search}>Search again</Button>
              </div>
            )}
            <form
              className="mt-3 flex items-center gap-2.5 border-t pt-3.5"
              onSubmit={(e) => {
                e.preventDefault()
                const host = address.trim()
                if (host) pair({ host, name: tv.found.find((t) => t.host === host)?.name })
              }}
            >
              <label htmlFor={field} className="shrink-0 text-small text-muted-foreground">Address</label>
              <Input id={field} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.20" inputMode="decimal" autoComplete="off" spellCheck={false} className="h-7 flex-1 rounded-full px-3 tabular" />
              <Button type="submit" size="sm" variant="outline" className="rounded-full px-3" disabled={!address.trim()}>Connect</Button>
            </form>
          </motion.div>
        ) : (
          <motion.div key="pair" {...swap}>
            <div className="flex items-center gap-3 py-1">
              <TvIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="truncate text-body font-medium">{picked.name ?? pairing?.name ?? picked.host}</p>
                {(picked.name ?? pairing?.name) && <p className="text-small text-muted-foreground tabular">{picked.host}</p>}
              </div>
              <span className="grid size-6 place-items-center">
                <AnimatePresence mode="popLayout" initial={false}>
                  {state === "connected" ? (
                    <motion.span key="done" initial={{ opacity: 0, scale: reduce ? 1 : 0.5 }} animate={{ opacity: 1, scale: 1 }} transition={reduce ? { duration: 0.15 } : { type: "spring", duration: 0.45, bounce: 0.35 }} className="grid size-6 place-items-center rounded-full bg-blue text-white">
                      <Check className="size-3.5" strokeWidth={3} aria-hidden />
                    </motion.span>
                  ) : state !== "failed" ? (
                    <motion.span key="busy" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.1 } }}>
                      <Spinner className="size-4 text-muted-foreground" aria-hidden />
                    </motion.span>
                  ) : null}
                </AnimatePresence>
              </span>
            </div>
            <p className="sr-only" role="status">{spoken[state]}</p>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.div key={state} {...swap}>
                {state === "needs_debugging" && <div className="mt-4"><FireTvGuide /></div>}
                {state === "waiting_for_allow" && (
                  <p className="mt-3 text-body text-pretty text-muted-foreground">On the TV, tick <span className="font-medium text-foreground">Always allow from this computer</span>, then choose <span className="font-medium text-foreground">OK</span>.</p>
                )}
                {state === "connected" && (
                  <div className="mt-4 flex justify-end">
                    <Button size="sm" className="rounded-full px-3.5" onClick={() => finish.current()} autoFocus>Done</Button>
                  </div>
                )}
                {state === "failed" && (
                  <>
                    <InlineError message={errors.tv ?? pairing?.message ?? "Couldn't connect."} />
                    <div className="mt-4 flex justify-end gap-2">
                      <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={back}>Back to the list</Button>
                      <Button size="sm" className="rounded-full px-3.5" onClick={() => pair(picked)} autoFocus>Try again</Button>
                    </div>
                  </>
                )}
              </motion.div>
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
    </Resize>
  )
}
