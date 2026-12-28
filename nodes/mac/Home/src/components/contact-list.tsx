import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { Building2, Pin } from "lucide-react"
import { photoKey } from "@/bridge/contacts"
import { PersonAvatar } from "@/components/person"
import type { Contact } from "@/lib/contacts"
import { clock, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"

export type ListItem = { head: string; person?: undefined } | { person: Contact; head?: undefined; note?: string; at?: number }

const ROW = 46
const HEAD = 30
const OVERSCAN = 6

export function ContactAvatar({ person, photo, className }: { person: Contact; photo?: string; className?: string }) {
  if (person.company && !photo) return <span className={cn("grid size-8 shrink-0 place-items-center rounded-[28%] bg-foreground/[0.07] text-muted-foreground", className)}><Building2 aria-hidden className="size-1/2" strokeWidth={1.75} /></span>
  return <PersonAvatar person={{ name: person.name, avatar: photo || undefined }} className={className} />
}

const Row = memo(function Row({ item, top, index, count, chosen, pinned, photo }: { item: Extract<ListItem, { person: Contact }>; top: number; index: number; count: number; chosen: boolean; pinned: boolean; photo?: string }) {
  const { person, note = person.subtitle, at } = item
  return (
    <div role="option" id={"contact-" + index} data-index={index} aria-selected={chosen} aria-setsize={count} aria-label={[person.name, note].filter(Boolean).join(", ")}
      style={{ top, height: ROW }}
      className={cn("absolute inset-x-0 flex cursor-default items-center gap-2.5 rounded-[10px] px-2.5", chosen ? "bg-foreground/[0.08] group-focus-visible/list:ring-2 group-focus-visible/list:ring-ring/60 group-focus-visible/list:ring-inset" : "hover:bg-foreground/[0.04]")}>
      <ContactAvatar person={person} photo={photo} className="size-8" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span dir="auto" className="min-w-0 flex-1 truncate text-body font-medium">{person.name}</span>
          {at !== undefined && <span className="shrink-0 text-small text-muted-foreground tabular">{dayLabel(at) === "Today" ? clock(at) : dayLabel(at)}</span>}
        </span>
        {note && <span dir="auto" className="block truncate text-small text-muted-foreground">{note}</span>}
      </span>
      {pinned && <Pin aria-label="Pinned" className="size-3 shrink-0 fill-current text-muted-foreground" />}
    </div>
  )
})

/** Every contact in one list, drawing only the rows on screen, so 5,000 scroll like 50. */
export function ContactList({ items, chosen, choose, open, isPinned, photos, scroll, onScroll }: {
  items: ListItem[]
  chosen?: Contact
  choose: (person: Contact) => void
  open: () => void
  isPinned: (person: Contact) => boolean
  photos: Record<string, string>
  /** Where to start, or on the chosen person when unset. */
  scroll?: number
  onScroll: (top: number) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const tops = useMemo(() => {
    const tops = [0]
    for (const item of items) tops.push(tops.at(-1)! + (item.person ? ROW : HEAD))
    return tops
  }, [items])
  const indexAt = (y: number) => {
    let low = 0, high = items.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (tops[middle + 1] <= y) low = middle + 1
      else high = middle
    }
    return low
  }
  const range = (top: number, height: number) => [Math.max(0, indexAt(top) - OVERSCAN), Math.min(items.length, indexAt(top + height) + OVERSCAN + 1)] as const
  const [view, setView] = useState({ top: scroll ?? 0, height: 900 })
  const [from, to] = range(view.top, view.height)
  const selected = useMemo(() => chosen ? items.findIndex(item => item.person === chosen) : -1, [items, chosen])

  const initial = useRef(tops[Math.max(0, selected)])
  const viewport = useRef({ top: scroll, height: 0 })
  const chosenId = chosen?.ids[0]
  const shown = useRef<{ id: string | undefined; top: number | undefined }>({ id: chosenId, top: undefined })
  const painted = useRef(false)
  useLayoutEffect(() => {
    const el = box.current!
    let placed = false
    const measure = () => {
      const height = el.clientHeight
      if (!height) return
      if (!placed) {
        placed = true
        el.scrollTop = viewport.current.top ?? Math.max(0, initial.current - height / 3)
      }
      const top = el.scrollTop
      viewport.current.top = top
      viewport.current.height = height
      setView(view => view.top === top && view.height === height ? view : { top, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { painted.current = true })
    })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      painted.current = false
      shown.current.top = undefined
    }
  }, [])

  useLayoutEffect(() => {
    const el = box.current!
    const height = el.clientHeight
    if (!height) return
    const previous = shown.current
    const top = selected < 0 ? undefined : tops[selected]
    shown.current = { id: chosenId, top }
    if (top === undefined) return
    const { top: lastTop, height: lastHeight } = viewport.current
    const movedInView = painted.current && previous.top !== undefined && previous.top !== top &&
      lastTop !== undefined && lastHeight > 0 &&
      previous.top < lastTop + lastHeight && previous.top + ROW > lastTop
    if (previous.id === chosenId && !movedInView) return
    const start = el.scrollTop
    const above = top - (items[selected - 1]?.head ? HEAD : 0)
    if (above < start) el.scrollTop = above
    else if (top + ROW > start + height) el.scrollTop = top + ROW - height
  }, [chosenId, selected, tops, items])

  const press = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return
    e.preventDefault()
    open()
  }
  return (
    <div ref={box} role="listbox" aria-label="Contacts" tabIndex={0} aria-activedescendant={selected >= from && selected < to ? "contact-" + selected : undefined}
      data-contact-list className="group/list min-h-0 flex-1 overflow-y-auto pb-3 outline-none [overflow-anchor:none] [scrollbar-width:thin]"
      onKeyDown={press}
      onDoubleClick={open}
      onClick={e => {
        const index = (e.target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index
        const person = index && items[Number(index)]?.person
        if (person) choose(person)
      }}
      onScroll={e => {
        const { scrollTop, clientHeight } = e.currentTarget
        if (!clientHeight) return
        viewport.current.top = scrollTop
        viewport.current.height = clientHeight
        onScroll(scrollTop)
        const next = range(scrollTop, clientHeight)
        if (next[0] !== from || next[1] !== to) setView({ top: scrollTop, height: clientHeight })
      }}>
      <div className="relative" style={{ height: tops.at(-1) }}>
        {items.slice(from, to).map((item, i) => {
          const index = from + i
          return item.person
            ? <Row key={item.person.ids[0]} item={item} top={tops[index]} index={index} count={items.length} chosen={index === selected} pinned={isPinned(item.person)} photo={photos[photoKey(item.person) ?? ""]} />
            : <h3 key={"head-" + item.head} style={{ top: tops[index], height: HEAD }} className="absolute inset-x-0 flex items-end px-2.5 pb-1 text-small font-medium text-muted-foreground">{item.head}</h3>
        })}
      </div>
    </div>
  )
}
