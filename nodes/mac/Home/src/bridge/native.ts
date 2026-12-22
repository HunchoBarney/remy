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

export function nativeBridge(): Bridge {
  const listeners = new Set<(message: Inbound) => void>()
  window.remy = { receive: (message) => listeners.forEach((listener) => listener(message)) }
  return {
    send: (message: Outbound) => window.webkit!.messageHandlers!.remy!.postMessage(message),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
