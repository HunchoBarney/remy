import { useState } from "react"
import type { Answer } from "@/bridge/types"
import { answerInvite, inviteKey, rsvpTarget, type Invite } from "@/lib/invite"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { InlineError } from "./inline-error"
import { Button } from "./ui/button"
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group"

const ANSWERS = ["yes", "maybe", "no"] as const
const label: Record<Answer, string> = { yes: "Yes", maybe: "Maybe", no: "No" }

/**
 * Yes, maybe or no to one invite, with his answer so far, the same wherever the event shows. A repeating event asks
 * which dates first, in the buttons' own place, so it works inside any card. `leaves`: the invite goes as he presses.
 */
export function InviteAnswer({ invite, status, leaves, onSent, className }: { invite: Invite; status?: Answer | "pending"; leaves?: boolean; onSent?: () => void; className?: string }) {
  const client = useClient()
  const { answers, connection, errors } = useRemyState()
  const [asking, setAsking] = useState<Answer>()
  const target = rsvpTarget(invite.id)
  const mine = answers[inviteKey(invite.id)]
  const sending = mine?.state === "sending"
  const current = sending ? mine.answer : status
  const send = async (answer: Answer, scope: "one" | "all") => {
    setAsking(undefined)
    if (await answerInvite(client, invite, answer, scope, leaves)) onSent?.()
  }
  const pick = (value: string) => {
    const answer = (value || current) as Answer
    if (invite.series) setAsking(answer)
    else if (value) void send(answer, "one")
  }
  const unsure = mine?.state === "unconfirmed" && mine.answer !== status
    ? `Google hasn’t confirmed your ${mine.answer}. Check Google Calendar before you answer again.` : undefined
  return (
    <div className={cn("min-w-0", className)}>
      {asking ? (
        <div role="group" aria-label={`${label[asking]} to which dates?`} className="flex flex-wrap items-center gap-1"
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAsking(undefined) } }}>
          <span className="mr-0.5 text-small text-muted-foreground">{label[asking]} to</span>
          <Button autoFocus size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => void send(asking, "one")}>This event</Button>
          <Button size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => void send(asking, "all")}>All events</Button>
          <Button size="xs" variant="ghost" className="rounded-full px-2" onClick={() => setAsking(undefined)}>Cancel</Button>
        </div>
      ) : (
        <ToggleGroup type="single" size="sm" variant="outline" spacing={0} aria-label="Going?" aria-busy={sending || undefined} disabled={sending || connection !== "online"}
          value={current === "pending" ? "" : current ?? ""} onValueChange={pick}>
          {ANSWERS.map((answer) => <ToggleGroupItem key={answer} value={answer} className="h-6 px-2.5 text-[12px] data-[state=on]:bg-primary data-[state=on]:font-semibold data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary data-[state=on]:hover:text-primary-foreground">{label[answer]}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
      <InlineError message={errors[target] ?? unsure} onDismiss={() => { client.clearError(target); client.forgetAnswer(invite.id) }} />
    </div>
  )
}
