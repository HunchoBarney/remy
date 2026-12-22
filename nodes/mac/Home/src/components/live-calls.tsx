import { usePhone } from "@/hooks/use-phone"
import { later } from "./later"

const ChatCalls = later(() => import("./phone-cards").then((m) => m.ChatCalls))
const CallNotice = later(() => import("./phone-cards").then((m) => m.CallNotice))

/** A call wherever he is: its card in a conversation, one line on the other pages. Home has the cards in Needs you. */
export function LiveCalls({ view }: { view: string }) {
  const { on } = usePhone()
  if (!on || view === "home") return null
  return view === "chat" || view === "thread" ? <ChatCalls results={view === "chat"} /> : <CallNotice />
}
