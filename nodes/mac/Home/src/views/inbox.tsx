import { type ReactNode, useState } from "react"
import { AppBrowser } from "@/components/app-browser"
import { NeedsYou } from "@/components/needs-you"
import { Proactive } from "@/components/proactive"
import { useNewRows } from "@/components/row"
import { Fresh, StaleLine } from "@/components/stale"

/** `decisions` are the caller's own cards, above everything else, and `decided` how many there are. */
export function Inbox({ onChat, decisions, decided, judged }: { onChat: () => void; decisions?: ReactNode; decided?: number; judged?: boolean }) {
  const [adding, setAdding] = useState(false)
  return (
    <div data-clear className="mx-auto w-full max-w-[720px] space-y-8 px-5 pt-1 pb-12">
      <StaleLine parts={["feed"]} />
      <NeedsYou title={useNewRows() ? "Needs you" : "Waiting on you"} limit={100} full judged={judged} decisions={decisions} decided={decided} onConnect={() => setAdding(true)} />
      <StaleLine parts={["suggestions"]} />
      <Fresh parts={["suggestions"]}><Proactive limit={8} onChat={onChat} /></Fresh>
      <AppBrowser open={adding} onOpenChange={setAdding} />
    </div>
  )
}
