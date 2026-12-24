import { createContext, useCallback, useEffect, useRef } from "react"
import { flushSync } from "react-dom"

const closing = ["dialog", "alertdialog"].map((role) => `[role=${role}][data-state=closed]`).join()

/** Whether the cursor is nowhere, or in a dialog that is going away. */
const lost = () => {
  const at = document.activeElement
  return !at || at === document.body || Boolean(at.closest(closing))
}

const cards = ["[data-detail-card]", "[data-slot=dialog-content]", "[data-slot=alert-dialog-content]"].map((card) => card + "[data-state=open]").join()

const take = (el: HTMLElement | null | undefined) => {
  el?.focus({ preventScroll: true })
  return Boolean(el) && document.activeElement === el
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

/** Where the cursor is. A menu is gone by the time what it opened closes, so in one it is the button that opened the menu. */
function here() {
  let at = document.activeElement as HTMLElement | null
  for (let menu = at?.closest("[role=menu]"); menu; menu = at?.closest("[role=menu]")) at = document.getElementById(menu.getAttribute("aria-labelledby") ?? "")
  return at === document.body ? null : at
}

/**
 * Remembers where the cursor was when a dialog opened and puts it back when it closes: there, on `or`, or on the page.
 * `or` is the one from while it was open, because a card that is closing may no longer know what it showed.
 * It goes back at once, so words typed while the dialog fades aren't lost. Where something else has the cursor by then,
 * it stays there. Opened again before it has faded, the dialog takes the cursor again. The handler is for the dialog's `onCloseAutoFocus`, for when it was taken away without closing.
 */
export function useCursorBack(open: boolean | undefined, or?: () => HTMLElement | undefined) {
  const from = useRef<HTMLElement | null>(null)
  const was = useRef(false)
  if (open && !was.current) from.current = here()
  was.current = Boolean(open)
  const other = useRef(or)
  if (open) other.current = or
  const back = useCallback(() => { if (lost() && !take(from.current) && !take(other.current?.())) toPage() }, [])
  const inside = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!open) return
    if (inside.current?.isConnected) take(inside.current)
    return () => {
      const at = document.activeElement as HTMLElement | null
      inside.current = at?.closest(closing) ? at : null
      back()
    }
  }, [open, back])
  return useCallback((event: Event) => {
    if (event.defaultPrevented) return
    back()
    if (from.current) event.preventDefault()
  }, [back])
}

/** Hands a dialog's `useCursorBack` to its content. */
export const CursorBack = createContext<(event: Event) => void>(() => {})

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
