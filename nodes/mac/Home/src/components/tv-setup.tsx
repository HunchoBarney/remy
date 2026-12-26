import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { motion, useReducedMotionConfig } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { Check, Tv as TvIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import type { TvBrand, TvPairState } from "@/bridge/types"
import { easeOut, useClient, useRemyState } from "@/state"
import guide from "../../../Resources/TVGuide/steps.json"
import { InlineError } from "./inline-error"
import { PressRow } from "./press-row"

/** How long the check shows before setup finishes on its own. */
const BEAT_MS = 1400

/** The one-time steps each kind of TV needs, shared with the native onboarding. **text** is bold. */
const steps = guide as Partial<Record<TvBrand, Partial<Record<TvPairState, string[]>>>>

const spoken: Record<TvPairState, string> = { connecting: "Connecting", needs_debugging: "Waiting for ADB debugging", waiting_for_allow: "Waiting for the TV", needs_code: "Enter the code shown on the TV", connected: "Connected", failed: "Couldn't connect" }

function Marked({ text }: { text: string }) {
  return <>{text.split(/\*\*(.+?)\*\*/).map((part, i) => (i % 2 ? <strong key={i} className="font-semibold">{part}</strong> : part))}</>
}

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

/** The code a TV shows while pairing. It sends itself once it has every character. */
function CodeField({ length, digits, onCode }: { length?: number; digits: boolean; onCode: (code: string) => void }) {
  const [code, setCode] = useState("")
  const change = (value: string) => {
    const next = (digits ? value.replace(/\D/g, "") : value.replace(/[^0-9a-z]/gi, "").toUpperCase()).slice(0, length ?? 12)
    setCode(next)
    if (length && next.length === length) onCode(next)
  }
  return (
    <form className="mt-3 flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (code) onCode(code) }}>
      <Input
        autoFocus
        value={code}
        onChange={(e) => change(e.target.value)}
        aria-label="Code"
        inputMode={digits ? "numeric" : "text"}
        autoComplete="one-time-code"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={length}
        placeholder={length ? "•".repeat(length) : undefined}
        className="h-9 w-44 rounded-lg text-center font-mono text-lead tracking-[0.35em] uppercase md:text-lead"
      />
      {!length && <Button type="submit" size="sm" variant="outline" className="rounded-full px-3" disabled={!code}>Connect</Button>}
    </form>
  )
}

/** Finds a TV and pairs with it, moving on by itself at every step. No chrome of its own: the Labs card and onboarding both wrap it. */
export function TVSetup({ onDone }: { onDone: () => void }) {
  const client = useClient()
  const { settings, writing, errors } = useRemyState()
  if (settings?.tv?.on === false) {
    return (
      <div className="space-y-3">
        <p className="text-body" role="status">TV control is off on this Mac.</p>
        <Button size="sm" className="rounded-full px-3" disabled={writing["tv-control"]} onClick={() => client.changeTv(true)}>Turn on TV control</Button>
        <InlineError message={errors["tv-control"]} />
      </div>
    )
  }
  return <SearchTV onDone={onDone} />
}

function useTVPairing(onDone: () => void) {
  const client = useClient()
  const { tv, errors } = useRemyState()
  const [picked, setPicked] = useState<{ host: string; name?: string } | null>(null)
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

  useEffect(() => {
    if (picked || !auto.current || tv !== client.state.tv) return
    if (tv.scanning || tv.found.length !== 1 || tv.pairing?.host !== tv.found[0].host) return
    auto.current = false
    setPicked(tv.found[0])
  }, [tv, picked, client])

  const pairing = picked && tv.pairing?.host === picked.host ? tv.pairing : null
  const state: TvPairState | null = !picked ? null : errors.tv ? "failed" : (pairing?.state ?? "connecting")
  const brand: TvBrand = pairing?.brand ?? tv.found.find((t) => t.host === picked?.host)?.brand ?? "fire_tv"
  useEffect(() => {
    if (state !== "connected") return
    const timer = setTimeout(() => finish.current(), BEAT_MS)
    return () => clearTimeout(timer)
  }, [state])

  const back = () => {
    auto.current = false
    client.cancelTv()
    setPicked(null)
  }

  return { client, tv, errors, pair, search, picked, pairing, state, brand, finish, back }
}

function SearchTV({ onDone }: { onDone: () => void }) {
  const { client, tv, errors, pair, search, picked, pairing, state, brand, finish, back } = useTVPairing(onDone)
  const reduce = Boolean(useReducedMotionConfig())
  const field = useId()
  const [address, setAddress] = useState("")
  const swap = { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: reduce ? 0.12 : 0.18, ease: easeOut } }

  if (!picked || !state) {
    return (
      <Resize>
        <InlineError message={errors.tv} onRetry={search} />
        {tv.found.length > 0 && (
          <ul aria-label="TVs" className="-mx-3">
            <AnimatePresence initial={false}>
              {tv.found.map((t) => (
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
            <p className="flex-1 text-body text-muted-foreground" role="status">No TV found</p>
            <Button size="sm" variant="outline" className="rounded-full px-3" onClick={search}>Search again</Button>
          </div>
        )}
        <form
          className="mt-3 flex items-center gap-2.5 border-t pt-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            const host = address.trim().replace(/:5555$/, "")
            if (host) pair({ host, name: tv.found.find((t) => t.host === host)?.name })
          }}
        >
          <label htmlFor={field} className="shrink-0 text-small text-muted-foreground">Address</label>
          <Input id={field} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.20" inputMode="decimal" autoComplete="off" spellCheck={false} className="h-7 flex-1 rounded-full px-3 tabular" />
          <Button type="submit" size="sm" variant="outline" className="rounded-full px-3" disabled={!address.trim()}>Connect</Button>
        </form>
      </Resize>
    )
  }

  const name = picked.name ?? pairing?.name
  const lines = steps[brand]?.[state] ?? []
  const waiting = state === "needs_debugging" ? (brand === "roku" ? "Waiting for Control by mobile apps…" : "Waiting for ADB debugging…") : state === "waiting_for_allow" ? (brand === "fire_tv" ? "Waiting for OK on the TV…" : "Waiting for the TV…") : null
  return (
    <Resize>
      <div className="flex items-center gap-3 py-1">
        <TvIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate text-body font-medium">{name ?? picked.host}</p>
          {name && <p className="text-small text-muted-foreground tabular">{picked.host}</p>}
        </div>
        <span className="grid size-6 place-items-center">
          <AnimatePresence mode="popLayout" initial={false}>
            {state === "connected" ? (
              <motion.span key="done" initial={{ opacity: 0, scale: reduce ? 1 : 0.5 }} animate={{ opacity: 1, scale: 1 }} transition={reduce ? { duration: 0.15 } : { type: "spring", duration: 0.45, bounce: 0.35 }} className="grid size-6 place-items-center rounded-full bg-blue text-white">
                <Check className="size-3.5" strokeWidth={3} aria-hidden />
              </motion.span>
            ) : state === "connecting" ? (
              <motion.span key="busy" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.1 } }}>
                <Spinner className="size-4 text-muted-foreground" aria-hidden />
              </motion.span>
            ) : null}
          </AnimatePresence>
        </span>
      </div>
      {!waiting && <p className="sr-only" role="status">{spoken[state]}</p>}
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div key={state} {...swap}>
          {lines.length > 1 ? (
            <ol role="list" aria-label="Steps" className="mt-4 space-y-2.5">
              {lines.map((line, i) => (
                <li key={line} className="flex gap-3 text-body text-pretty">
                  <span className="grid size-5 shrink-0 place-items-center rounded-full bg-muted text-small font-semibold text-muted-foreground tabular" aria-hidden>{i + 1}</span>
                  <span className="pt-px"><Marked text={line} /></span>
                </li>
              ))}
            </ol>
          ) : lines.length === 1 && <p className="mt-3 text-body text-pretty"><Marked text={lines[0]} /></p>}
          {waiting && (
            <p className="mt-4 flex items-center gap-2.5 text-small text-muted-foreground" role="status">
              <Spinner className="size-3.5" aria-hidden />
              {waiting}
            </p>
          )}
          {state === "needs_code" && (
            <>
              <InlineError message={pairing?.message} />
              <CodeField length={pairing?.length ?? (brand === "apple_tv" ? 4 : brand === "google_tv" ? 6 : undefined)} digits={brand === "apple_tv"} onCode={(code) => client.sendTvCode(picked.host, code)} />
            </>
          )}
          {state === "connected" && (
            <div className="mt-4 flex justify-end">
              <Button variant="primary" size="sm" className="rounded-full px-3.5" onClick={() => finish.current()} autoFocus>Done</Button>
            </div>
          )}
          {state === "failed" && (
            <>
              <InlineError message={errors.tv ?? pairing?.message ?? "Couldn't connect."} />
              <div className="mt-4 flex justify-end gap-2">
                <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={back}>Back to the list</Button>
                <Button variant="primary" size="sm" className="rounded-full px-3.5" onClick={() => pair(picked)} autoFocus>Try again</Button>
              </div>
            </>
          )}
        </motion.div>
      </AnimatePresence>
    </Resize>
  )
}
