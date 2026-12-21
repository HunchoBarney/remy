import { lazy, Suspense } from "react"
import { usePhone } from "@/hooks/use-phone"

const ChatCalls = lazy(async () => ({ default: (await import("./phone-cards")).ChatCalls }))
const CallNotice = lazy(async () => ({ default: (await import("./phone-cards")).CallNotice }))

/** A call wherever he is: its card in Chat, one line on the other pages. Home has the cards in Needs you. */
export function LiveCalls({ view }: { view: string }) {
  const { on } = usePhone()
  if (!on || view === "home") return null
  return <Suspense>{view === "chat" ? <ChatCalls /> : <CallNotice />}</Suspense>
}
