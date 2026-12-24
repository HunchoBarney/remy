/** How long the window keeps its size before the drag counts as over. */
const DONE_MS = 200

/**
 * Stops a list from scrolling while the window's size changes: `ref={stillWhileResizing}`. WebKit keeps one picture of all
 * of a list that scrolls and draws it again for each new size, the part out of view too. Of one that can't scroll it draws
 * what shows. His place stays. Scroll bars that take up room would move the page as they go, so such a list is left alone.
 */
export function stillWhileResizing(el: HTMLElement | null) {
  if (!el) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const scroll = () => { timer = undefined; el.style.overflowY = "" }
  const still = () => {
    if (!timer && (el.scrollHeight <= el.clientHeight || el.offsetWidth !== el.clientWidth)) return
    if (!timer) el.style.overflowY = "hidden"
    clearTimeout(timer)
    timer = setTimeout(scroll, DONE_MS)
  }
  window.addEventListener("resize", still)
  return () => { window.removeEventListener("resize", still); clearTimeout(timer); scroll() }
}
