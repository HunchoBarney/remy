import { Button } from "@/components/ui/button"
import type { MailOut } from "@/lib/mail"
import { checkOnly } from "@/bridge/mail-request"
import { openInGmail } from "./open-link"
import { useDesk } from "./use-mail"

/** Why a message he sent hasn't gone. */
export const whyStuck = (out: MailOut) => checkOnly(out) ? "May have sent. Check before replying." : out.state === "unsure" ? "Gmail didn’t say it was sent" : ["Not sent", out.error].filter(Boolean).join(" · ")

/** What he can do with a message that didn't go. */
export function StuckActions({ out }: { out: MailOut }) {
  const desk = useDesk()
  if (out.state === "failed" && out.thread && out.more && !out.compose && !out.draft) {
    return <Button size="xs" variant="ghost" className="rounded-full" onClick={() => desk.reopen(out.key, out)}>Review reply</Button>
  }
  if (checkOnly(out)) return (
    <span className="flex flex-wrap items-center">
      {out.compose
        ? <Button size="xs" variant="ghost" className="rounded-full" onClick={() => desk.sendAgain(out.key, out)}>Check Sent</Button>
        : <Button size="xs" variant="ghost" className="rounded-full" onClick={() => desk.reopen(out.key, out)}>Review reply</Button>}
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => openInGmail(out.thread!, desk.address(out.account))}>Review in Gmail</Button>
    </span>
  )
  return (
    <span className="flex shrink-0 items-center">
      <Button size="xs" variant="ghost" className="rounded-full" onClick={() => desk.sendAgain(out.key, out)}>Send again</Button>
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.reopen(out.key, out)}>Open</Button>
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.clearOut(out.key)}>Dismiss</Button>
    </span>
  )
}
