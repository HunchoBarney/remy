import { useSyncExternalStore } from "react"

const STORED = "remy.mail.folders"
const read = () => { try { return localStorage.getItem(STORED) } catch { return null } }

let choice = read()
/** Whether the list, the mail and the message all fit side by side. */
let room = true
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const tell = () => listeners.forEach((listener) => listener())

const shown = () => choice ? choice === "shown" : room

export function setMailRoom(next: boolean) {
  if (next === room) return
  room = next
  tell()
}

export function showMailFolders(show: boolean) {
  choice = show ? "shown" : "hidden"
  try { localStorage.setItem(STORED, choice) } catch { /* private mode */ }
  tell()
  requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-mail-folders]")?.focus({ preventScroll: true }))
}

/** Whether Mail's folders are on screen: his choice, remembered between launches. Until he makes one, they show where there's room. */
export const useMailFolders = () => useSyncExternalStore(subscribe, shown, shown)
