import { createContext, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"

const closing = ["dialog", "alertdialog", "menu"].map((role) => `[role=${role}][data-state=closed]`).join()

/** Whether the cursor is nowhere, or in something that is going away. */
const lost = () => {
  const at = document.activeElement
  return !at || at === document.body || Boolean(at.closest(closing))
}

const cards = ["[data-detail-card]", "[data-slot=dialog-content]", "[data-slot=alert-dialog-content]", "[data-slot=sheet-content]"].map((card) => card + "[data-state=open]").join()

const take = (el: HTMLElement | null | undefined) => {
  if (!el || el.closest(closing)) return false
  el.focus({ preventScroll: true })
  return document.activeElement === el
}

/** Puts the cursor on the card open over the page, unless something open already has it. False where nothing is open. */
const toCard = () =>
  Boolean(document.activeElement?.closest("[role=dialog][data-state=open], [role=alertdialog][data-state=open]")) || [...document.querySelectorAll<HTMLElement>(cards)].reverse().some(take)

/**
 * Puts the cursor on the page he is looking at, or on the card open over it. The page can hold it only until he moves on
 * or clicks: a page that always could would take every click on its blank space, and Page Down wouldn't scroll what he clicked in.
 */
export function toPage() {
  if (toCard()) return true
  const page = document.querySelector<HTMLElement>("[data-page]")
  if (!page) return false
  const free = () => page.removeAttribute("tabindex")
  page.tabIndex = -1
  page.addEventListener("blur", free, { once: true })
  page.addEventListener("pointerdown", free, { once: true, capture: true })
  return take(page)
}

/** Where each thing that opens over the page gives the cursor back, by its id. The best place comes first. */
const places = new Map<string, { current: HTMLElement[] }>()

const over = (el: Element | null) => el?.closest<HTMLElement>("[data-over]")?.dataset.over

const opener = (id: string) => document.querySelector<HTMLElement>(`[data-opener="${id}"]`)

/** Where to give the cursor back if it is on `at` now: there, or if what `at` is in has closed by then, where that gave it back. On the page itself, it is nowhere. */
const from = (at: Element | null): HTMLElement[] =>
  !at || at.matches("body, [data-page]") ? [] : [at as HTMLElement, ...(places.get(over(at) ?? "")?.current ?? [])]

/** What he did that is being answered now. Radix wraps a press outside in an event of its own. */
const doing = (): Event | undefined => (window.event as CustomEvent<{ originalEvent?: Event } | undefined> | undefined)?.detail?.originalEvent ?? window.event

/** What is open over the page, by its id, in the order it opened: the last is on top. */
const layers: { id: string; close: () => void }[] = []

interface Opens { open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void }

/**
 * For anything that opens over the page. Gives the cursor back when it closes: to the button that opened it, else to where
 * the cursor was, else to its button as it is now, which a pick may have drawn anew, else to `or`, else to the page. `or`
 * is the one from while it was open, because a card that is closing may no longer know what it showed. Where a key opened
 * it with the cursor nowhere, it goes to the page and not to the button: Enter there would press what he never went to.
 *
 * It goes back at once, so words typed while it fades aren't lost, and again once it has left the page if a press took it
 * nowhere meanwhile. It only gives back a cursor it had, or one that was nowhere when it opened or on something now
 * gone: where he has moved on to something else, that keeps it, because taking the cursor from what he opened next would
 * close it. Opened again before it has faded, it takes the cursor again.
 *
 * Radix holds the cursor in a menu or dialog until just after what he picked there has shown, so a box that takes the
 * cursor as it appears is refused it. That box is where it goes then. Radix also puts the cursor back in a menu that is
 * fading when the mouse leaves an item, so what had it gets it again.
 *
 * Radix gives Escape to what is on top only a moment after that has opened. One he presses before then reaches what is
 * under it, and is passed on to what is on top.
 *
 * Returns what its Radix root needs, and what its button and its content need, for `CursorBack`.
 */
export function useCursorBack({ open, defaultOpen = false, onOpenChange }: Opens, or?: () => HTMLElement | undefined) {
  const id = useId()
  const [own, setOwn] = useState(defaultOpen)
  const shown = open ?? own
  const back = useRef<HTMLElement[]>([])
  const was = useRef(false)
  const pressed = useRef(false)
  const next = useRef<HTMLElement>(undefined)
  const seen = useRef(false)
  const opened = useRef(0)
  if (shown && !was.current) {
    next.current = undefined
    seen.current = true
    back.current = from(pressed.current ? opener(id) : document.activeElement)
    pressed.current = false
  }
  was.current = shown
  const other = useRef(or)
  if (shown) other.current = or
  const had = useRef(false)
  const inside = useRef<HTMLElement | null>(null)
  const close = useRef(() => {})

  const { give, late } = useMemo(() => {
    const give = () => {
      if (!(had.current || !back.current.some((el) => el.isConnected)) || !(lost() || around(document.activeElement, back.current[0]))) return
      if (!take(next.current) && !back.current.some(take) && !(back.current.length && take(opener(id))) && !take(other.current?.())) toPage()
    }
    return { give, late: (event: Event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      give()
    } }
  }, [id])

  useEffect(() => {
    places.set(id, back)
    return () => void places.delete(id)
  }, [id])
  useLayoutEffect(() => {
    if (!shown) return
    opened.current = performance.now()
    had.current = over(document.activeElement) === id
    // A box that keeps the cursor while its choices are open takes it back before this hears it had gone.
    const moved = () => {
      const el = document.activeElement as HTMLElement
      if (over(el) === id) { had.current = true; inside.current = el } else if (!around(el, back.current[0])) had.current = false
    }
    document.addEventListener("focusin", moved)
    const layer = { id, close: () => close.current() }
    layers.push(layer)
    return () => {
      document.removeEventListener("focusin", moved)
      layers.splice(layers.indexOf(layer), 1)
    }
  }, [shown, id])
  useEffect(() => {
    if (!shown) {
      if (!seen.current) return
      const taken = ({ target, relatedTarget }: FocusEvent) => {
        // Opened again, a box in it can take the cursor before this has stopped listening.
        if (!was.current && over(target as HTMLElement) === id && over(relatedTarget as HTMLElement | null) !== id && !take(relatedTarget as HTMLElement | null)) give()
      }
      document.addEventListener("focusin", taken)
      return () => document.removeEventListener("focusin", taken)
    }
    if (inside.current?.isConnected) take(inside.current)
    const refused = ({ target, relatedTarget }: FocusEvent) => {
      if (!was.current && relatedTarget && over(target as HTMLElement) === id && over(relatedTarget as HTMLElement) !== id) next.current = relatedTarget as HTMLElement
    }
    document.addEventListener("focusout", refused, true)
    return () => {
      document.removeEventListener("focusout", refused, true)
      if (!had.current) inside.current = null
      give()
    }
  }, [shown, id, give])

  const change = useCallback((on: boolean) => {
    // Radix also takes the press that opens it again, before it has faded, for a press outside it.
    // An Escape he pressed while it was still opening is meant for it.
    const by = doing()
    if (!on && by && by.type !== "keydown" && by.timeStamp <= opened.current) return
    const top = layers.at(-1)
    if (!on && top && top.id !== id && (by as KeyboardEvent | undefined)?.key === "Escape" && layers.some((layer) => layer.id === id)) return top.close()
    if (on) { opened.current = performance.now(); pressed.current = true }
    setOwn(on)
    onOpenChange?.(on)
  }, [id, onOpenChange])
  useLayoutEffect(() => { close.current = () => change(false) }, [change])
  return [{ open: shown, onOpenChange: change }, useMemo(() => ({ id, late }), [id, late])] as const
}

/** Whether `el` is a box around the place, such as the dialog its button is in. Picking something can put the cursor on that box first: that isn't him. */
const around = (el: Element | null, place?: HTMLElement) => Boolean(el && place && el !== place && el.contains(place) && !el.matches("[data-page]"))

/** Hands what `useCursorBack` returns to the button (`id`, as `data-opener`) and the content (`id`, as `data-over`, and `late`, for its `onCloseAutoFocus`). */
export const CursorBack = createContext<{ id?: string; late: (event: Event) => void }>({ late: () => {} })

/**
 * Does what he picked in search. Search closes first, so whatever opens can take the cursor and gives it back to where it
 * was before the search. Where `place` changed and nothing in it took it, `land` puts it there. A card still open over
 * the new place keeps it, even from a box there that takes it by itself: he would be typing into something he can't see.
 */
export function pick(close: () => void, act: () => void, place: () => unknown, land: () => void = toPage) {
  flushSync(close)
  const was = place(), at = document.activeElement
  flushSync(act)
  const now = document.activeElement
  if (place() === was) return
  if (now === at || lost() || !now?.closest("[data-page], [role=dialog], [role=alertdialog]")) land()
  toCard()
}
