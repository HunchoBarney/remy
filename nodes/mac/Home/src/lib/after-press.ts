let pressing = false
const ends = ["pointerup", "pointercancel", "dragend"] as const
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (e) => { pressing = !e.button && !e.ctrlKey }, true)
  for (const end of ends) window.addEventListener(end, () => { pressing = false }, true)
}

/** What a field he leaves empty does by going away. When a press took him out of it, the page moves only once that press has landed where he aimed it, and not if it brought him back. */
export function afterPress(field: HTMLElement, leave: () => void) {
  if (!pressing) return leave()
  const landed = () => {
    for (const end of ends) window.removeEventListener(end, landed, true)
    // The click comes after the pointer is up.
    setTimeout(() => { if (document.activeElement !== field) leave() })
  }
  for (const end of ends) window.addEventListener(end, landed, true)
}
