import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react"
import { cn } from "@/lib/utils"
import type { RemyClient } from "@/bridge/client"
import type { GmailReview, ReviewReply } from "@/bridge/types"

type Check = { key: string; reviews?: GmailReview[]; error?: string; take?: () => GmailReview[] | undefined }

export function useHomeReview(client: RemyClient, requests: ReviewReply[], unsure?: boolean) {
  const { homeGeneration, connection, featuresCurrent, features } = client.state
  const desk = client.mail.desk
  const saving = useSyncExternalStore(desk?.subscribe ?? client.mail.subscribe, () =>
    requests.some(({ key }) => key && desk?.snapshot().composers[key]?.saved === "saving"))
  return useGmailReview(requests, JSON.stringify([homeGeneration, connection, featuresCurrent, features.includes("gmail.review.v1"), unsure]),
    (reply) => client.reviewReply(reply), (ticket) => client.send({ type: "feed.review.cancel", ticket }), saving)
}

export function useGmailReview<T>(requests: T[], session: string, prepare: (value: T) => Promise<GmailReview>, cancel: (ticket: string) => void, paused = false) {
  const [check, setCheck] = useState<Check>()
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([session, requests, attempt, paused])
  const needed = requests.length > 0
  const start = useEffectEvent(() => requests.map(prepare))
  const drop = useEffectEvent(cancel)

  useEffect(() => {
    setCheck(undefined)
    if (!needed || paused) return
    let closed = false
    const held: GmailReview[] = []
    let used = false
    const timer = setTimeout(() => {
      void Promise.all(start().map(async (pending) => {
        const review = await pending
        if (!review?.ticket) throw new Error("Update Remy to review this reply.")
        if (review.checkOnly) {
          drop(review.ticket)
          throw new Error("Can’t verify this conversation. Check Sent in Gmail before trying again.")
        }
        if (closed) drop(review.ticket)
        else held.push(review)
        return review
      })).then((reviews) => {
        if (!closed) setCheck({ key, reviews, take() {
          if (closed || used) return
          used = true
          setCheck({ key, error: "Review again before another attempt." })
          return reviews
        } })
      }, (error) => {
        if (!closed) setCheck({ key, error: error instanceof Error ? error.message : "Couldn’t check the conversation." })
      })
    }, 350)
    const expiry = setTimeout(() => {
      if (!closed && !used) {
        closed = true
        setCheck({ key, error: "Check the conversation again before sending." })
      }
    }, 270_000)
    return () => {
      closed = true
      clearTimeout(timer)
      clearTimeout(expiry)
      if (!used) held.forEach(({ ticket }) => drop(ticket))
    }
  }, [key, needed, paused])

  const match = check?.key === key ? check : undefined
  return {
    ready: !needed || !!match?.take,
    reviews: match?.reviews,
    error: match?.error,
    refresh: () => setAttempt((n) => n + 1),
    take: () => match?.take?.(),
  }
}

export function GmailCheck({ review, error, refresh, unsure, inline }: { inline?: boolean; review?: GmailReview; error?: string; refresh: () => void; unsure?: boolean }) {
  if (!review) return <p role="status" className={cn("text-small text-muted-foreground", inline ? "max-h-full overflow-y-auto break-words" : "my-2")}>{error ?? "Checking the conversation…"}{error && <button type="button" className="ml-2 underline" onClick={refresh}>Check again</button>}</p>
  const details = <>
    <p className="break-words text-muted-foreground">From {review.from} · To {review.to.join(", ")}
      {review.cc && <> · Cc {review.cc.join(", ")}</>}{review.bcc && <> · Bcc {review.bcc.join(", ")}</>}
    </p>
    {review.subject !== undefined && <p className="whitespace-pre-wrap break-words text-muted-foreground">Subject: {review.subject || "(no subject)"}</p>}
    {review.signature && <p className={cn("whitespace-pre-wrap break-words text-muted-foreground", !inline && "max-h-16 overflow-y-auto")}>Gmail signature: {review.signature}</p>}
    <div className={cn("space-y-2 rounded-lg bg-muted/60 p-2.5", !inline && "max-h-40 overflow-y-auto")}>
      {review.messages.slice().reverse().map((line) => <div key={line.id} className="break-words">
        <div className="text-muted-foreground">{line.sent ? "You" : line.from}</div>
        <p dir="auto" className="whitespace-pre-wrap">{line.text || "Open Gmail to read this message."}</p>
      </div>)}
    </div>
  </>
  return <section aria-label="Gmail reply review" className={inline ? "flex h-full flex-col gap-1.5 text-small" : "my-2 space-y-1.5 text-small"}>
    {inline ? <div tabIndex={0} className="min-h-0 space-y-1.5 overflow-y-auto rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/60">{details}</div> : details}
    <p className={unsure ? "text-coral" : "text-muted-foreground"}>{unsure ? "Delivery unconfirmed. Sending again could deliver twice." : "If you’ve already replied, sending again could deliver twice."}</p>
  </section>
}
