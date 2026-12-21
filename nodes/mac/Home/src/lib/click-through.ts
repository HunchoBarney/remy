/** The longest gap (ms) between presses that still makes them one double-click; macOS's and Chromium's default. */
export const REPEAT_PRESS_MS = 500
/** The furthest (px) a repeated press may land from the last one and still count as the same spot. */
export const REPEAT_PRESS_PX = 4

const CONTROL = "a[href], button, input, select, textarea, summary, [contenteditable], [tabindex], [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=checkbox], [role=radio], [role=switch]"

/** The control a press on `target` activates, or the element itself when it is no control. */
function control(target: EventTarget | null) {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  if (!element) return null
  const label = element.closest("label")
  return element.closest(CONTROL) ?? label?.control ?? element
}

const installed = new WeakMap<Document, { count: number; remove: () => void }>()

/**
 * A press that reveals, replaces or navigates leaves something new under the pointer, and the next press of the same
 * double-click lands on it. That press, its click and its dblclick reach the page only when they land on the control
 * the press sequence started on. Single presses, keyboard and assistive-technology clicks (detail 0) are untouched.
 * Returns the uninstaller; installs once per document however many callers ask.
 */
export function guardClickThrough(doc: Document = document) {
  const existing = installed.get(doc)
  if (existing) {
    existing.count++
  } else {
    let origin: Element | null = null
    let last = { x: 0, y: 0, at: -Infinity }
    let pressing = false
    let held = false
    const lands = (target: EventTarget | null) => Boolean(origin?.isConnected) && control(target) === origin
    const stop = (event: Event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const press = (event: Event) => {
      const e = event as PointerEvent
      if (!e.isPrimary || e.button !== 0) return
      const repeat = e.timeStamp - last.at <= REPEAT_PRESS_MS && Math.abs(e.clientX - last.x) <= REPEAT_PRESS_PX && Math.abs(e.clientY - last.y) <= REPEAT_PRESS_PX
      last = { x: e.clientX, y: e.clientY, at: e.timeStamp }
      pressing = true
      held = repeat && !lands(e.target)
      if (!repeat) origin = control(e.target)
      if (held) stop(e)
    }
    const follow = (event: Event) => {
      const e = event as MouseEvent
      if (e.button !== 0 || (e.type === "click" && e.detail === 0)) return
      if (e.type === "click" && !pressing) {
        held = false
        if (e.detail === 1) origin = control(e.target)
      }
      if (e.type !== "pointerup" && e.detail >= 2 && !lands(e.target)) held = true
      if (e.type === "click") pressing = false
      if (held) stop(e)
    }
    const types = ["pointerup", "mousedown", "mouseup", "click", "dblclick"] as const
    doc.addEventListener("pointerdown", press, true)
    for (const type of types) doc.addEventListener(type, follow, true)
    installed.set(doc, { count: 1, remove: () => {
      doc.removeEventListener("pointerdown", press, true)
      for (const type of types) doc.removeEventListener(type, follow, true)
    } })
  }
  let removed = false
  return () => {
    const entry = installed.get(doc)
    if (removed || !entry) return
    removed = true
    if (--entry.count > 0) return
    entry.remove()
    installed.delete(doc)
  }
}
