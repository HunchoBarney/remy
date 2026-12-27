import { Button } from "@/components/ui/button"
import type { MailOut } from "@/lib/mail"
import { useDesk } from "./use-mail"

/** Why a message he sent hasn't gone. */
export const whyStuck = (out: MailOut) => out.state === "unsure" ? "Delivery unconfirmed" : ["Not sent", out.error].filter(Boolean).join(" · ")

/** What he can do with a message that didn't go. */
export function StuckActions({ out }: { out: MailOut }) {
  const desk = useDesk()
  const unsure = out.state === "unsure"
  const reply = out.thread && !out.compose?.forward
  const kept = (unsure || reply) && out.compose?.draft_files
  return (
    <span className="flex min-w-0 flex-wrap items-center">
      {unsure && <span className="basis-full px-2 pb-1 text-small text-pretty text-muted-foreground">Checking won’t resend. Sending a new copy could deliver it twice.</span>}
      {kept && <span className="basis-full px-2 pb-1 text-small text-pretty text-muted-foreground">Files can’t be copied. Check Drafts in Gmail to use them.</span>}
      {unsure
        ? <Button size="xs" variant="ghost" className="rounded-full" onClick={() => void desk.checkSent(out.key)}>Check Sent</Button>
        : !reply && <Button size="xs" variant="ghost" className="rounded-full" onClick={() => desk.sendAgain(out.key)}>Send again</Button>}
      {kept
        ? out.compose?.text.trim() && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.reopen(out.key, out.compose)}>New text draft</Button>
        : <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.reopen(out.key)}>{unsure ? "New draft" : reply ? "Review reply" : "Open"}</Button>}
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.clearOut(out.key)}>Dismiss</Button>
    </span>
  )
}
