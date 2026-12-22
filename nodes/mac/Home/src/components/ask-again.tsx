import type { Turn } from "@/bridge/types"
import { Button } from "@/components/ui/button"
import { useClient, useRemyState } from "@/state"

/** Under an answer a restart cut off: asks its question again, until he has. */
export function AskAgain({ turn, turns }: { turn: Turn; turns: Turn[] }) {
  const client = useClient()
  const { connection, paused } = useRemyState()
  const asked = turn.again && turns.find(({ id }) => id === turn.again)
  if (!asked || turns.slice(turns.indexOf(turn) + 1).some(({ who, text }) => who === "you" && text === asked.text)) return null
  return <Button size="xs" variant="outline" disabled={connection !== "online" || paused} onClick={() => client.ask(asked.text)} className="mt-2 rounded-full">Ask again</Button>
}
