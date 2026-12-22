import { useEffect, useRef } from "react"
import { useClient } from "@/state"
import { useShown } from "./use-awake"

const EVERY_MS = 45_000

/** Keeps the mail current while the window is on screen: a look every 45 seconds, and one as it comes back into view. Opening Home asks for everything anyway. */
export function useMailCheck() {
  const client = useClient()
  const shown = useShown()
  const away = useRef(false)
  useEffect(() => {
    if (!shown) {
      away.current = true
      return
    }
    if (away.current) client.checkMail()
    away.current = false
    const timer = setInterval(() => client.checkMail(), EVERY_MS)
    return () => clearInterval(timer)
  }, [client, shown])
}
