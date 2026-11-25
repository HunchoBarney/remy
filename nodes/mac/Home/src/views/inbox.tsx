import { NeedsYou } from "@/components/needs-you"

export function Inbox() {
  return (
    <div className="mx-auto w-full max-w-[720px] px-8 pt-2 pb-10">
      <p className="mb-4 text-[13px] text-muted-foreground">Everything waiting on you across your apps, not just the top five on Home.</p>
      <NeedsYou title="Waiting on you" limit={100} />
    </div>
  )
}
