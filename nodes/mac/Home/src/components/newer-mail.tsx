import { useKnown } from "@/lib/known"
import { useRemyState } from "@/state"

/** On a card he is answering: the last message that came since, by who wrote it. */
export function NewerMail({ item }: { item: string }) {
  const known = useKnown()
  const last = useRemyState().newerMail[item]?.messages.at(-1)
  if (!last) return null
  return <p role="status" className="mt-1.5 line-clamp-3 w-full text-small text-muted-foreground"><span className="font-medium text-foreground">{known(last.from).name}</span> {last.text.replace(/\s+/g, " ")}</p>
}
