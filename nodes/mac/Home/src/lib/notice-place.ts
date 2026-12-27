import { useEffect, useState, type RefObject } from "react"

export interface Box { left: number; top: number; right: number; bottom: number }

const GAP = 12
/** How far notices are from the bottom of the window, and how much of each one behind another shows. */
const EDGE = 24, BEHIND = 14

/** Whether they touch or nearly do. A pixel under the gap, for sizes that round. */
const near = (a: Box, b: Box, by = GAP - 1) => a.left < b.right + by && b.left < a.right + by && a.top < b.bottom + by && b.top < a.bottom + by

/** The left edge nearest the middle where notices of this size, `edge` above the bottom of `page`, keep clear of all of `keep`. Undefined when there is no such place. */
export function clearLeft(size: { width: number; height: number }, page: Box, middle: number, keep: Box[], edge = EDGE): number | undefined {
  const bottom = page.bottom - edge, off = (left: number) => Math.abs(left + size.width / 2 - middle)
  return [middle - size.width / 2, ...keep.flatMap((box) => [box.left - GAP - size.width, box.right + GAP])]
    .filter((left) => left >= page.left + GAP && left + size.width <= page.right - GAP)
    .sort((a, b) => off(a) - off(b))
    .find((left) => !keep.some((box) => near({ left, top: bottom - size.height, right: left + size.width, bottom }, box)))
}

/** Where notices keep clear of all of `keep`: at the bottom of `page`, or else right above one of `over`, the lowest there is. */
export function clearPlace(size: { width: number; height: number }, page: Box, middle: number, keep: Box[], over: Box[]): { left: number; edge: number } | undefined {
  for (const edge of [EDGE, ...over.map((box) => page.bottom - box.top + GAP).filter((edge) => edge > EDGE && edge + size.height + GAP <= page.bottom - page.top).sort((a, b) => a - b)]) {
    const left = clearLeft(size, page, middle, keep, edge)
    if (left !== undefined) return { left, edge }
  }
}

/** Where these are on the screen. One in a menu he opened is over the notices already. */
const boxes = (selector: string) => [...document.querySelectorAll(selector)].filter((el) => !el.closest("[data-radix-popper-content-wrapper]")).map((el) => el.getBoundingClientRect()).filter((box) => box.width && box.height && box.bottom > 0 && box.top < innerHeight)

/**
 * Keeps notices off everything marked `data-clear`, which is what he is asked, a card or dialog he opened, and his day, and then off the boxes he types in too.
 * They always keep off `data-box`, a message box with its buttons and what waits above it.
 * A list marked `data-above-notices` ends above them while they are up.
 * They move beside it, or right above a message box. With no room there they fold into one pile, and the page ends above it until they go or its width changes. True while folded.
 */
export function useNoticePlace(notices: RefObject<HTMLElement | null>) {
  const [folded, setFolded] = useState(false)
  useEffect(() => {
    const root = document.documentElement.style
    const set = (name: string, px?: number) => {
      const value = px === undefined ? "" : px + "px"
      if (root.getPropertyValue(name) !== value) root.setProperty(name, value)
    }
    let timer: ReturnType<typeof setInterval> | undefined, room = 0, foldedAt = ""
    const place = () => {
      const list = notices.current?.querySelector<HTMLElement>("ol")
      const heights = [...list?.querySelectorAll<HTMLElement>("[data-sonner-toast]:not([data-removed=true], [data-visible=false])") ?? []].map((one) => one.offsetHeight)
      if (!list || !heights.length) {
        clearInterval(timer)
        timer = undefined
        room = 0
        setFolded(false)
        set("--notice-middle")
        set("--notice-edge")
        set("--notice-under")
        return set("--notice-room")
      }
      // What he scrolls or opens under them moves without a word, so they look again while they are up.
      timer ??= setInterval(place, 100)
      const hovered = list.matches(":hover")
      const height = heights.reduce((sum, height) => sum + height + BEHIND, -BEHIND)
      const page = document.querySelector("[data-shell=next] [data-page]")
      if (hovered && !room) {
        const edge = parseFloat(root.getPropertyValue("--notice-edge")) || EDGE
        return set("--notice-under", page ? edge + height + GAP : undefined)
      }
      const left = page?.getBoundingClientRect().left ?? 0, at = left + "," + innerWidth
      if (!hovered && (!room || at !== foldedAt)) {
        const keep = page ? boxes("[data-clear]") : [], over = page ? boxes("[data-box]") : [], width = list.offsetWidth
        const clear = clearPlace({ width, height }, { left, top: 0, right: innerWidth, bottom: innerHeight }, innerWidth / 2, [...keep, ...over, ...(keep.length ? boxes("textarea") : [])], over)
          ?? (keep.length || over.length ? undefined : { left: innerWidth / 2 - width / 2, edge: EDGE })
        room = 0
        foldedAt = at
        setFolded(clear === undefined)
        set("--notice-middle", clear && clear.left + width / 2)
        set("--notice-edge", clear && clear.edge > EDGE ? clear.edge : undefined)
        set("--notice-under", clear && page ? clear.edge + height + GAP : undefined)
        if (clear !== undefined) return set("--notice-room")
      }
      room = Math.max(room, EDGE + Math.max(...heights) + 2 * BEHIND + GAP)
      // Under the pointer the pile opens, and the page ends above all of it.
      set("--notice-room", hovered ? Math.max(room, EDGE + height + GAP) : room)
    }
    const seen = new MutationObserver(place)
    seen.observe(notices.current!, { childList: true, subtree: true })
    window.addEventListener("resize", place)
    return () => { seen.disconnect(); clearInterval(timer); window.removeEventListener("resize", place) }
  }, [notices])
  return folded
}
