import { useSyncExternalStore } from "react"

/** Whether Home's dither band shows; a variant can turn it off while it's mounted. */
let dither = true
const listeners = new Set<() => void>()
export function setDither(on: boolean) { dither = on; listeners.forEach((l) => l()) }
export const useDither = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => dither)
