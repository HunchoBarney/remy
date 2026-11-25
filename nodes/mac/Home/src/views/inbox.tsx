import { NeedsYou } from "@/components/needs-you"
import { Proactive } from "@/components/proactive"

export function Inbox() {
  return (
    <div className="mx-auto w-full max-w-[720px] space-y-8 px-5 pt-1 pb-12">
      <NeedsYou title="Waiting on you" limit={100} full />
      <Proactive limit={8} />
    </div>
  )
}
