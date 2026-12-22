import { DetailCard } from "@/components/detail-card"
import { Writer } from "./writer"
import { useDesk, useMail } from "./use-mail"

/** A new message or a forward, on the centred card. Closing it keeps the draft. */
export default function WriterCard() {
  const desk = useDesk()
  const composer = useMail((state) => Object.values(state.composers).filter((one) => one.card && !one.shut).at(-1))
  const root = document.querySelector<HTMLElement>("[data-shell]")
  const close = () => { if (composer) desk.close(composer.key) }
  return (
    <DetailCard open={composer !== undefined} onOpenChange={(open) => { if (!open) close() }} container={root} layoutId="mail-compose" title={composer?.kind === "forward" ? "Forward" : "New message"}>
      {composer && <Writer key={composer.key} composer={composer} onClose={close} />}
    </DetailCard>
  )
}
