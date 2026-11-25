import { useSyncExternalStore } from "react"

/** The two rev 6 directions the preview picker flips between. The native app always runs the first. */
export const directions = [
  { id: "ledger", name: "Ledger" },
  { id: "desk", name: "Desk" },
] as const
export type Direction = (typeof directions)[number]["id"]

const initial = () => {
  if (typeof location === "undefined") return 0
  const v = Number(new URLSearchParams(location.search).get("v"))
  return v >= 1 && v <= directions.length ? v - 1 : 0
}
let index = initial()
const listeners = new Set<() => void>()

export function setDirection(i: number) {
  if (i < 0 || i >= directions.length) return
  index = i
  const url = new URL(location.href)
  url.searchParams.set("v", String(i + 1))
  history.replaceState(null, "", url)
  listeners.forEach((l) => l())
}

export const useDirectionIndex = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => index)
export const useDirection = (): Direction => directions[useDirectionIndex()].id
