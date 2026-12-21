import { useState } from "react"
import { AppBrowser } from "@/components/app-browser"
import { NeedsYou } from "@/components/needs-you"
import { Proactive } from "@/components/proactive"
import { Fresh, StaleLine } from "@/components/stale"

export function Inbox({ onChat }: { onChat: () => void }) {
  const [adding, setAdding] = useState(false)
  return (
    <div className="mx-auto w-full max-w-[720px] space-y-8 px-5 pt-1 pb-12">
      <NeedsYou title="Waiting on you" limit={100} full onConnect={() => setAdding(true)} />
      <StaleLine parts={["feed"]} />
      <StaleLine parts={["suggestions"]} />
      <Fresh parts={["suggestions"]}><Proactive limit={8} onChat={onChat} /></Fresh>
      <AppBrowser open={adding} onOpenChange={setAdding} />
    </div>
  )
}
