import { ConfirmCard } from "@/components/cards"
import { PersonAvatar } from "@/components/person"
import { Row, ROW_CARD, Rows } from "@/components/row"
import type { MailOut } from "@/lib/mail"
import { mailInbox } from "@/lib/mail-inbox"
import { useRemyState } from "@/state"
import { StuckActions, whyStuck } from "./stuck"
import { useDesk, useMail } from "./use-mail"

export const useStuck = (): MailOut[] => {
  const mailbox = useMail((state) => state.mailbox)
  return useMail((state) => state.outbox).filter((out) => (out.state === "failed" || out.state === "unsure") && (!mailbox || out.account === mailbox))
}

/** Over every list, whatever he has open: what Remy can't send without his yes, and what he sent that didn't go. */
export function Waiting() {
  const desk = useDesk()
  const { confirms } = mailInbox(useRemyState())
  const stuck = useStuck()
  if (!confirms.length && !stuck.length) return null
  return (
    <div className="max-h-[50%] shrink-0 overflow-y-auto p-1.5">
      <Rows>
        {confirms.map((confirm) => <div key={confirm.id} className={ROW_CARD}><ConfirmCard confirm={confirm} row /></div>)}
        {stuck.map((out) => (
          <Row key={out.key} lead={<PersonAvatar person={{ name: out.to[0] ?? "" }} />} title={out.subject || "(No subject)"} about={["To " + out.to.join(", ")]} onPress={() => out.state === "unsure" ? void desk.checkSent(out.key) : desk.reopen(out.key)}>
            <p className="text-small text-pretty text-coral">{whyStuck(out)}</p>
            <div className="-ml-2 pt-0.5" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}><StuckActions out={out} /></div>
          </Row>
        ))}
      </Rows>
    </div>
  )
}
