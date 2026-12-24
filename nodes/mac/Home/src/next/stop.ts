import { toast } from "sonner"
import type { Answer, Work } from "@/work/model"
import { useStore } from "@/work/store"

/** The conversations Stop couldn't confirm, by name. */
export const unstopped = (work: Work, { unconfirmed = [] }: Answer) => unconfirmed.map((id) => work.threads.find((t) => t.id === id)?.title ?? "one task")

/** Stops conversations and what they started, and says which of them didn't confirm. */
export function useStopThread() {
  const store = useStore()
  return async (...threads: string[]) => {
    const answers = await Promise.all(threads.map((thread) => store.run({ type: "stop", thread })))
    const left = [...new Set(answers.flatMap((answer) => (answer ? unstopped(store.read(), answer) : [])))]
    if (left.length) toast.error(`Couldn’t confirm ${left.join(", ")} stopped.`)
  }
}
