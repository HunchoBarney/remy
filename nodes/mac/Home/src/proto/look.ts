import { useSyncExternalStore } from "react"

export const looks = [
  { id: "briefing", name: "Briefing" },
  { id: "desk", name: "Desk" },
  { id: "console", name: "Console" },
] as const
export type Look = (typeof looks)[number]["id"]

const listeners = new Set<() => void>()
const first = Number(new URLSearchParams(location.search).get("v"))
let index = first >= 1 && first <= looks.length ? first - 1 : 0
let replays = 0
function apply() {
  const id = looks[index].id
  document.documentElement.dataset.look = id
  let dither = true
  try { dither = localStorage.getItem("remy.dither") !== "off" } catch { /* private mode */ }
  document.documentElement.dataset.dither = id === "desk" && dither ? "on" : "off"
}
apply()

export function setLook(i: number) {
  if (i < 0 || i >= looks.length) return
  index = i
  replays++
  apply()
  const url = new URL(location.href)
  url.searchParams.set("v", String(i + 1))
  history.replaceState(null, "", url)
  listeners.forEach((fn) => fn())
}

export function replayLook() {
  replays++
  listeners.forEach((fn) => fn())
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }

export function useLookIndex() {
  return useSyncExternalStore(subscribe, () => index)
}

export function useLook(): Look {
  return looks[useLookIndex()].id
}

export function useMountKey() {
  return useSyncExternalStore(subscribe, () => replays)
}
