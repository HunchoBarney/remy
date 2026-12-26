import { useEffect, useId, useRef, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { InlineError } from "@/components/inline-error"
import { useWords } from "@/hooks/use-words"
import { useClient, useRemyState } from "@/state"

/** Send feedback: the text goes to the Mac, which adds the last request ids and posts it to the brain. */
export function FeedbackDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const client = useClient()
  const { errors, sent } = useRemyState()
  const [text = "", setText] = useWords<string>("feedback")
  const [sending, setSending] = useState(false)
  const since = useRef(0)
  const target = `feedback-${useId()}`

  const sentAt = sent[target]
  const sendError = errors[target]
  useEffect(() => {
    if (!sending) return
    if ((sentAt ?? 0) > since.current) {
      setSending(false)
      setText(undefined)
      onOpenChange(false)
      toast("Feedback sent")
    } else if (sendError) {
      setSending(false)
    }
  }, [sending, sentAt, sendError, onOpenChange, setText])

  const send = () => {
    if (!text.trim() || sending) return
    since.current = Date.now() - 1
    setSending(true)
    client.send({ type: "feedback.send", text: text.trim() }, target)
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) client.clearError(target); onOpenChange(o) }}>
      <DialogContent aria-describedby={undefined} className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Send feedback</DialogTitle>
        </DialogHeader>
        <Textarea
          autoFocus
          value={text}
          maxLength={4000}
          onChange={(e) => setText(e.target.value || undefined)}
          onKeyDown={(e) => { if (e.key === "Enter" && e.metaKey) { e.preventDefault(); send() } }}
          placeholder="What happened?"
          className="min-h-28 max-h-64 resize-none"
        />
        <p className="-mt-2 text-small text-muted-foreground">Sent with your name so the Remy team can follow up.</p>
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
        <DialogFooter>
          <Button variant="primary" onClick={send} disabled={!text.trim() || sending} className="rounded-full px-4">Send</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
