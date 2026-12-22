import { Button } from "@/components/ui/button"
import type { MailOut } from "@/lib/mail"
import { useDesk } from "./use-mail"

/** Why a message he sent hasn't gone. */
export const whyStuck = (out: MailOut) => out.state === "unsure" ? "Gmail didn’t say it was sent" : ["Not sent", out.error].filter(Boolean).join(" · ")

/** What he can do with a message that didn't go. */
export function StuckActions({ out }: { out: MailOut }) {
  const desk = useDesk()
  return (
    <span className="flex shrink-0 items-center">
      <Button size="xs" variant="ghost" className="rounded-full" onClick={() => desk.sendAgain(out.key)}>Send again</Button>
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.reopen(out.key)}>Open</Button>
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => desk.clearOut(out.key)}>Dismiss</Button>
    </span>
  )
}
