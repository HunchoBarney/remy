import type { Bridge, Inbound, Outbound } from "./types"

declare global {
  interface Window {
    remyAppOnly?: boolean
    webkit?: { messageHandlers?: { remy?: { postMessage(message: unknown): void }; remyNotes?: { postMessage(message: {session: string; request: import("./notes").NotesRequest}): Promise<import("./notes").NotesReply> } } }
    remy?: { receive(message: Inbound): void }
  }
}

export const isNative = () => Boolean(window.webkit?.messageHandlers?.remy)

export function acknowledgeNativeView(view: string, revision: number | undefined, thread?: string) {
  const blocked = document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
  window.webkit?.messageHandlers?.remy?.postMessage({ type: "view.rendered", view: blocked ? null : view, revision: revision ?? null, ...(thread && !blocked && { thread }) })
}

/** Where the Mac asked to go before a shell that can go there was showing. */
let asked: unknown
/** Keeps the last place asked for until a shell takes it. */
export function keepNavigation() {
  const keep = (event: Event) => { asked = (event as CustomEvent).detail }
  // Capturing, so it runs before the shell that takes it.
  window.addEventListener("remy:navigate", keep, true)
  return () => window.removeEventListener("remy:navigate", keep, true)
}
/** Reads it without taking it, so the shell that may replace this one still can. */
export const keptNavigation = () => asked
export function takeNavigation() {
  const detail = asked
  asked = undefined
  return detail
}

export function nativeBridge(): Bridge {
  const listeners = new Set<(message: Inbound) => void>()
  window.remy = { receive: (message) => listeners.forEach((listener) => listener(message)) }
  return {
    workHome: () => window.remyHomeKey || null,
    send: (message: Outbound, workHome) => window.webkit!.messageHandlers!.remy!.postMessage(workHome === undefined ? message : { ...message, workHome }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
