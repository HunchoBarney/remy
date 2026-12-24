import { toast } from "sonner"
import type { Answer, Work } from "@/work/model"
import { useStore } from "@/work/store"

/** The conversations Stop couldn't confirm, by name. */
export const unstopped = (work: Work, { unconfirmed = [] }: Answer) => unconfirmed.map((id) => work.threads.find((t) => t.id === id)?.title ?? "one task")

/** Stops one conversation and what it started, and says which of them didn't confirm. Resolves true once all of it has stopped. */
export function useStopThread() {
  const store = useStore()
  return async (thread: string) => {
    const answer = await store.run({ type: "stop", thread })
    const left = answer ? unstopped(store.read(), answer) : []
    if (left.length) toast.error(`Couldn’t confirm ${left.join(", ")} stopped.`)
    return Boolean(answer) && !left.length
  }
}
