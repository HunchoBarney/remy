import { useState } from "react"
import type { Turn } from "@/bridge/types"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { useClient, useRemyState } from "@/state"

/** Under an answer a restart cut off: asks its question again, until he has. */
export function AskAgain({ turn, turns }: { turn: Turn; turns: Turn[] }) {
  const client = useClient()
  const { connection, paused, errors } = useRemyState()
  const [sent, setSent] = useState(false)
  const asked = turn.again && turns.find(({ id }) => id === turn.again)
  if (!asked || turns.slice(turns.indexOf(turn) + 1).some(({ who, text }) => who === "you" && text === asked.text)) return null
  const target = `ask-again-${turn.id}`
  const ask = async () => {
    setSent(true)
    setSent(!!await client.write({ type: "request", text: asked.text, via: "typed", receipt: true }, target, "ok"))
  }
  return (
    <>
      <Button size="xs" variant="outline" disabled={sent || connection !== "online" || paused} onClick={() => void ask()} className="mt-2 rounded-full">Ask again</Button>
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </>
  )
}
