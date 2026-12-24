import { useContext } from "react"
import { toast } from "sonner"
import type { Answer, Work } from "@/work/model"
import { useStore } from "@/work/store"
import { CodeHere } from "./code/here"

/** The conversations Stop couldn't confirm, by name. */
export const unstopped = (work: Work, { unconfirmed = [] }: Answer) => unconfirmed.map((id) => work.threads.find((t) => t.id === id)?.title ?? "one task")

/** Stops conversations and what they started, and says which of them didn't confirm. While Remy's servers can't be reached, this Mac stops what runs on it. */
export function useStopThread() {
  const store = useStore()
  const code = useContext(CodeHere)
  return async (...threads: string[]) => {
    const answers = await Promise.all(threads.map((thread) => store.run({ type: "stop", thread })))
    const work = store.read()
    // The servers may have taken a Stop that never got to this Mac before the link went.
    const cut = threads.flatMap((thread, i) => (answers[i]?.unreached ? [thread] : work.offline ? answers[i]?.unconfirmed ?? [] : []))
    if (cut.length) await import("@/lib/stop-everything").then((m) => m.stopHere(toast, work, code, cut)).catch(() => toast.error("Remy couldn’t confirm that stopped"))
    const left = work.offline ? [] : [...new Set(answers.flatMap((answer) => (answer ? unstopped(work, answer) : [])))]
    if (left.length) toast.error(`Couldn’t confirm ${left.join(", ")} stopped.`)
  }
}
