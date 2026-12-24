import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, Check, CircleHelp, Clock3, FileText, Minus, Plus, Presentation, Sheet, X as No } from "lucide-react"
import type { CalEvent, Draft, FileRef, Message, Person, Pin, Related } from "@/bridge/types"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { ago, clock as timeOf, dayLabel } from "@/lib/format"
import { clock } from "@/lib/clock"
import { useKnown } from "@/lib/known"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { AppLogo } from "./app-logo"
import { useNamedGuests } from "./contact-search"
import { logoOf, PersonAvatar } from "./person"

const who = (p: Person) => (p.you ? "You" : p.name)
const appNames: Record<string, string> = { slack: "Slack", gmail: "Gmail", github: "GitHub", linear: "Linear", googlecalendar: "Calendar", googledrive: "Drive", asana: "Asana", figma: "Figma", googlemaps: "Maps", safari: "Safari", remy: "Remy" }
export const appName = (slug: string) => appNames[slug] ?? slug
const size = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} KB`)

function useOpen() {
  const client = useClient()
  return (target?: string) => target && client.send({ type: "open", target })
}

/** Messages exactly as they were written: who, where, when, and a way back to the original. */
export function Conversation({ messages }: { messages: Message[] }) {
  const open = useOpen()
  const known = useKnown()
  return (
    <ol className="space-y-2">
      {messages.map((said) => ({ ...said, from: known(said.from) })).map((m, i) => (
        <li key={i} className="group/msg flex gap-3 rounded-card bg-muted/55 px-3 py-2.5">
          <PersonAvatar person={m.from} size="sm" app={m.from.you ? undefined : m.app} className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="flex items-baseline gap-1.5 text-small">
              <span className="truncate font-medium">{who(m.from)}</span>
              {m.where && <span className="truncate text-muted-foreground">{m.where}</span>}
              <span className="shrink-0 text-faint tabular">{ago(m.at, clock())}</span>
              {m.url && (
                <button onClick={() => open(m.url)} aria-label={`Open in ${appName(m.app)}`} className="ml-auto shrink-0 rounded-full p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover/msg:opacity-100 focus-visible:opacity-100"><ArrowUpRight className="size-3.5" /></button>
              )}
            </p>
            <p className="mt-0.5 text-body text-pretty whitespace-pre-wrap">{m.text}</p>
          </div>
        </li>
      ))}
    </ol>
  )
}

const kindIcon = { pdf: FileText, slides: Presentation, doc: FileText, sheet: Sheet, image: FileText, file: FileText }
const kindName = { pdf: "PDF", slides: "Slides", doc: "Doc", sheet: "Sheet", image: "Image", file: "File" }

/** A file with its real preview when the app gives one, and where it lives. */
export function FileTile({ file, large }: { file: FileRef; large?: boolean }) {
  const open = useOpen()
  const Icon = kindIcon[file.kind]
  const wide = file.kind === "slides" || file.kind === "image"
  const meta = [kindName[file.kind], file.pages && `${file.pages} ${file.kind === "slides" ? "slides" : "pages"}`, file.size && size(file.size), file.modified && `edited ${ago(file.modified, clock())}`].filter(Boolean).join(" · ")
  return (
    <button onClick={() => open(file.url)} className={cn("group/file flex w-full gap-3 rounded-card border bg-card p-2 text-left transition-[background-color,transform] hover:bg-muted/50 active:scale-[0.99]", large && "flex-col")}>
      <span className={cn("relative grid shrink-0 place-items-center overflow-hidden rounded-[7px] border bg-white", large ? "aspect-video w-full" : wide ? "h-[45px] w-[80px]" : "h-[56px] w-[44px]")}>
        {file.preview ? <img src={file.preview} alt="" className="size-full object-cover" draggable={false} /> : <Icon className="size-5 text-muted-foreground" />}
      </span>
      <span className="min-w-0 flex-1 self-center px-0.5">
        <span className="flex items-center gap-1.5">
          <AppLogo src={logoOf(file.app)} name={file.app} className="size-3.5 rounded-[3px]" />
          <span className="truncate text-body font-medium">{file.name}</span>
        </span>
        <span className="mt-0.5 block truncate text-small text-muted-foreground">{meta}</span>
        <span className="block truncate text-small text-faint">{file.where}</span>
      </span>
    </button>
  )
}

/** The message Remy wrote, editable where it sits, with who it goes to. */
export function DraftBox({ draft, text, onText, onFocus, maybeSent, placeholder, caret }: { draft: Draft; text: string; onText: (text: string) => void; onFocus?: () => void; maybeSent?: boolean; placeholder?: string; caret?: number }) {
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (caret === undefined) return
    const id = requestAnimationFrame(() => {
      field.current?.focus({ preventScroll: true })
      field.current?.setSelectionRange(caret, caret)
    })
    return () => cancelAnimationFrame(id)
  }, [caret])
  return (
    <div className="overflow-hidden rounded-card border bg-card focus-within:border-ring/60 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]">
      <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2 text-small">
        <AppLogo src={logoOf(draft.app)} name={draft.app} className="size-4 rounded" />
        <span className="text-muted-foreground">To</span>
        {draft.to.map((p) => (
          <span key={p.name} className="inline-flex items-center gap-1.5 rounded-full bg-muted py-0.5 pr-2 pl-0.5">
            <PersonAvatar person={p} size="sm" className="size-4! [&_[data-slot=avatar-fallback]]:text-[7px]" />
            {p.name}
          </span>
        ))}
        {maybeSent && <span className="ml-auto text-coral">May have sent</span>}
      </div>
      {draft.subject && <p className="border-b px-3 py-2 text-body">{draft.subject}</p>}
      <Textarea ref={field} aria-label="Message" placeholder={placeholder} value={text} onChange={(e) => onText(e.target.value)} onFocus={onFocus} className="min-h-24 resize-none rounded-none border-0 px-3 py-2.5 text-body shadow-none [field-sizing:content] focus-visible:ring-0" />
    </div>
  )
}

/** Nearby context: earlier threads, meetings, tasks, changed files. Each opens where it lives. */
export function RelatedList({ items }: { items: Related[] }) {
  const open = useOpen()
  const now = clock()
  return (
    <ul className="-mx-2">
      {items.map((r, i) => {
        const when = r.kind === "pr" || !r.at ? "" : r.at > now ? `${dayLabel(r.at, now)}, ${timeOf(r.at)}` : ago(r.at, now)
        return (
          <li key={i}>
            <button onClick={() => open(r.url ?? r.app)} className="flex w-full items-start gap-2.5 rounded-row px-2 py-1.5 text-left transition-colors hover:bg-muted/70">
              <AppLogo src={logoOf(r.app)} name={r.app} className="mt-0.5 size-4 rounded" />
              <span className="min-w-0 flex-1">
                <span className={cn("block truncate text-body", r.kind === "pr" && "font-mono text-[12px]")}>{r.title}</span>
                {(r.meta || when) && <span className="block truncate text-small text-muted-foreground tabular">{[when, r.meta].filter(Boolean).join(" · ")}</span>}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

const statusIcon = { yes: Check, no: No, maybe: CircleHelp, pending: Clock3 }
const statusTone = { yes: "text-lime-600 dark:text-lime-400", no: "text-coral", maybe: "text-amber-500", pending: "text-faint" }

export const guestSummary = (people: NonNullable<CalEvent["attendees"]>) => `${people.length} people · ${people.filter((p) => p.status === "yes").length} going`

export function Attendees({ people }: { people: NonNullable<CalEvent["attendees"]> }) {
  const named = useNamedGuests(people)
  return (
    <ul className="space-y-1.5">
      {named.map((p) => {
        const Icon = statusIcon[p.status ?? "pending"]
        return (
          <li key={p.email ?? p.name} title={p.email} className="flex items-center gap-2.5 text-body">
            <PersonAvatar person={p} size="sm" />
            <span className="min-w-0 flex-1 truncate">{who(p)}{p.organizer && <span className="text-muted-foreground"> · organizer</span>}</span>
            <Icon className={cn("size-3.5 shrink-0", statusTone[p.status ?? "pending"])} aria-label={p.status ?? "pending"} />
          </li>
        )
      })}
    </ul>
  )
}

const Z = 16
const tileOf = (lat: number, lon: number, z = Z) => {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return { x: ((lon + 180) / 360) * n, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n }
}

const placeOf = (x: number, y: number, z: number) => {
  const n = 2 ** z
  const fixed = (v: number) => Number(v.toFixed(6))
  return { lat: fixed((Math.atan(Math.sinh(Math.PI * (1 - (2 * Math.min(Math.max(y, 0), n)) / n))) * 180) / Math.PI), lon: fixed(((((x / n) % 1) + 1) % 1) * 360 - 180) }
}
const mapTone = "dark:[filter:invert(0.92)_hue-rotate(180deg)_saturate(0.6)]"

function MapPin() {
  return (
    <span className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-full">
      <svg width="22" height="28" viewBox="0 0 22 28" aria-hidden><path d="M11 27s9-8.6 9-15.5A9 9 0 0 0 2 11.5C2 18.4 11 27 11 27Z" fill="#E85262" stroke="#fff" strokeWidth="2" /><circle cx="11" cy="11.5" r="3.2" fill="#fff" /></svg>
    </span>
  )
}

const MapCredit = () => <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className="absolute right-1 bottom-1 rounded bg-background/80 px-1 text-[9px] text-muted-foreground">© OpenStreetMap</a>

/** A street map that slides under its pin, by dragging or with the arrow keys, to choose a point. At most 512 px wide. */
export function PinMap({ pin, onMove, className }: { pin: Pin; onMove: (pin: Pin) => void; className?: string }) {
  const [z, setZ] = useState(Z)
  const held = useRef<{ x: number; y: number; from: { x: number; y: number }; moved?: boolean } | null>(null)
  const at = tileOf(pin.lat, pin.lon, z)
  const n = 2 ** z
  const tx = Math.floor(at.x), ty = Math.floor(at.y)
  const slide = (from: { x: number; y: number }, dx: number, dy: number) => onMove(placeOf(from.x + dx / 256, from.y + dy / 256, z))
  const drag = (e: { clientX: number; clientY: number }) => { const h = held.current; if (h && (h.moved ||= e.clientX !== h.x || e.clientY !== h.y)) slide(h.from, h.x - e.clientX, h.y - e.clientY) }
  return (
    <div className={cn("relative h-[260px] overflow-hidden rounded-card border bg-muted", className)}>
      <div
        role="application"
        aria-label="Drop-off map"
        tabIndex={0}
        className="absolute inset-0 cursor-grab touch-none rounded-card outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
        onPointerDown={(e) => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); held.current = { x: e.clientX, y: e.clientY, from: at } } }}
        onPointerMove={drag}
        onPointerUp={(e) => { drag(e); held.current = null }}
        onLostPointerCapture={() => { held.current = null }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 64 : 8
          const by = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, [number, number]>)[e.key]
          if (by) { e.preventDefault(); slide(at, ...by) }
        }}
      >
        <span className={cn("pointer-events-none absolute top-1/2 left-1/2 block", mapTone)} style={{ transform: `translate(${(tx - at.x) * 256}px, ${(ty - at.y) * 256}px)` }}>
          {[-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => ty + dy >= 0 && ty + dy < n && (
            <img key={`${z}/${tx + dx}/${ty + dy}`} src={`https://tile.openstreetmap.org/${z}/${(tx + dx + n) % n}/${ty + dy}.png`} alt="" width={256} height={256} draggable={false} className="absolute max-w-none" style={{ left: dx * 256, top: dy * 256 }} />
          )))}
        </span>
        <MapPin />
      </div>
      <div className="absolute top-2 right-2 flex flex-col gap-1">
        <Button size="icon-sm" variant="outline" aria-label="Zoom in" disabled={z >= 18} onClick={() => setZ(z + 1)}><Plus /></Button>
        <Button size="icon-sm" variant="outline" aria-label="Zoom out" disabled={z <= 4} onClick={() => setZ(z - 1)}><Minus /></Button>
      </div>
      <MapCredit />
    </div>
  )
}

/** An OpenStreetMap street map around a place, with a pin. Pressing it opens Maps. */
export function MapTile({ lat, lon, name, className }: { lat: number; lon: number; name: string; className?: string }) {
  const open = useOpen()
  const { x, y } = tileOf(lat, lon)
  const tx = Math.floor(x), ty = Math.floor(y)
  const px = (x - tx) * 256, py = (y - ty) * 256
  const tiles = [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => ({ dx, dy })))
  return (
    <div className={cn("relative h-[132px] overflow-hidden rounded-card border bg-muted", className)}>
      <button onClick={() => open(`https://maps.apple.com/?q=${encodeURIComponent(name)}&ll=${lat},${lon}`)} aria-label={`${name} in Maps`} className="absolute inset-0">
        <span className={cn("absolute top-1/2 left-1/2 block", mapTone)} style={{ transform: `translate(${-256 - px}px, ${-256 - py}px)` }}>
          {tiles.map(({ dx, dy }) => (
            <img key={`${dx}${dy}`} src={`https://tile.openstreetmap.org/${Z}/${tx + dx}/${ty + dy}.png`} alt="" width={256} height={256} draggable={false} className="absolute max-w-none" style={{ left: (dx + 1) * 256, top: (dy + 1) * 256 }} />
          ))}
        </span>
        <MapPin />
      </button>
      <MapCredit />
    </div>
  )
}
