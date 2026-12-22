import { useEffect, useRef } from "react"
import { useClient } from "@/state"
import { useShown } from "./use-awake"

const EVERY_MS = 45_000
const IDLE_MS = 3 * 60_000
const IDLE_EVERY_MS = 15 * 60_000
const USES = ["pointermove", "pointerdown", "keydown", "wheel"] as const

/**
 * Keeps the mail current while the window is on screen: a look every 45 seconds while he uses it, every 15 minutes once he
 * hasn't touched it for three, and one as he comes back. Each look is a paid call a mailbox. Opening Home asks for everything anyway.
 */
export function useMailCheck() {
  const client = useClient()
  const shown = useShown()
  const away = useRef(false)
  useEffect(() => {
    if (!shown) {
      away.current = true
      return
    }
    let used = performance.now()
    let looked = used
    const look = () => {
      looked = performance.now()
      client.checkMail()
    }
    const use = () => {
      const now = performance.now()
      const idle = now - used >= IDLE_MS
      used = now
      if (idle && now - looked >= EVERY_MS) look()
    }
    if (away.current) look()
    away.current = false
    const timer = setInterval(() => {
      const now = performance.now()
      if (now - used < IDLE_MS || now - looked >= IDLE_EVERY_MS) look()
    }, EVERY_MS)
    for (const event of USES) window.addEventListener(event, use, { passive: true, capture: true })
    return () => {
      clearInterval(timer)
      for (const event of USES) window.removeEventListener(event, use, { capture: true })
    }
  }, [client, shown])
}
