import type { Bridge, Inbound, Outbound } from "./types"

declare global {
  interface Window {
    webkit?: { messageHandlers?: { remy?: { postMessage(message: unknown): void } } }
    remy?: { receive(message: Inbound): void }
  }
}

export const isNative = () => Boolean(window.webkit?.messageHandlers?.remy)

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
