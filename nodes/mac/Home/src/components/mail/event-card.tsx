import { Dialog } from "@/components/ui/dialog"
import { EventDraft } from "@/components/quick-event"
import type { MailEventDraft } from "@/lib/mail"

/** What Remy read as an event, in the same card a new event is made on. */
export default function EventCard({ event, onClose }: { event: MailEventDraft; onClose: () => void }) {
  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}><EventDraft draft={event} close={onClose} /></Dialog>
}
