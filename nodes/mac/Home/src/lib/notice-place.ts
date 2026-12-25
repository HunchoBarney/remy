import { useEffect, useState, type RefObject } from "react"

export interface Box { left: number; top: number; right: number; bottom: number }

const GAP = 12
/** How far notices are from the bottom of the window, and how much of each one behind another shows. */
const EDGE = 24, BEHIND = 14

/** Whether they touch or nearly do. A pixel under the gap, for sizes that round. */
const near = (a: Box, b: Box, by = GAP - 1) => a.left < b.right + by && b.left < a.right + by && a.top < b.bottom + by && b.top < a.bottom + by

/** The left edge nearest the middle where notices of this size, at the bottom of `page`, keep clear of all of `keep`. Undefined when there is no such place. */
export function clearLeft(size: { width: number; height: number }, page: Box, middle: number, keep: Box[]): number | undefined {
  const bottom = page.bottom - EDGE, off = (left: number) => Math.abs(left + size.width / 2 - middle)
  return [middle - size.width / 2, ...keep.flatMap((box) => [box.left - GAP - size.width, box.right + GAP])]
    .filter((left) => left >= page.left + GAP && left + size.width <= page.right - GAP)
    .sort((a, b) => off(a) - off(b))
    .find((left) => !keep.some((box) => near({ left, top: bottom - size.height, right: left + size.width, bottom }, box)))
}

/** Where these are on the screen. One in a menu he opened is over the notices already. */
const boxes = (selector: string) => [...document.querySelectorAll(selector)].filter((el) => !el.closest("[data-radix-popper-content-wrapper]")).map((el) => el.getBoundingClientRect()).filter((box) => box.width && box.height && box.bottom > 0 && box.top < innerHeight)

/**
 * Keeps notices off everything marked `data-clear`, which is what he is asked, a card or dialog he opened, and his day, and then off the boxes he types in too.
 * They move beside it. With no room there they fold into one pile, and the page ends above it until they go or its width changes. True while folded.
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
        return set("--notice-room")
      }
      // What he scrolls or opens under them moves without a word, so they look again while they are up.
      timer ??= setInterval(place, 100)
      const hovered = list.matches(":hover")
      if (hovered && !room) return
      const height = heights.reduce((sum, height) => sum + height + BEHIND, -BEHIND)
      const page = document.querySelector("[data-shell=next] [data-page]"), left = page?.getBoundingClientRect().left ?? 0, at = left + "," + innerWidth
      if (!hovered && (!room || at !== foldedAt)) {
        const keep = page ? boxes("[data-clear]") : [], width = list.offsetWidth
        const clear = keep.length ? clearLeft({ width, height }, { left, top: 0, right: innerWidth, bottom: innerHeight }, innerWidth / 2, [...keep, ...boxes("textarea")]) : innerWidth / 2 - width / 2
        room = 0
        foldedAt = at
        setFolded(clear === undefined)
        set("--notice-middle", clear === undefined ? undefined : clear + width / 2)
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
