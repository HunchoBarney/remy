import { useContext, useEffect } from "react"
import { toast } from "sonner"
import type { CodeClient, CodeThread } from "@/bridge/code"
import type { Answer, Work } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { CodeHere } from "./code/here"

/** The conversations Stop couldn't confirm, by name. */
export const unstopped = (work: Work, { unconfirmed = [] }: Answer) => unconfirmed.map((id) => work.threads.find((t) => t.id === id)?.title ?? "one task")

/** Stops conversations and what they started, and says which of them didn't confirm. While Remy's servers can't be reached, this Mac stops what runs on it. Resolves true once the servers confirmed all of it. */
export function useStopThread() {
  const store = useStore()
  const code = useContext(CodeHere)
  return async (...threads: string[]) => {
    const before = code.getSnapshot().threads
    const answers = await Promise.all(threads.map((thread) => store.run({ type: "stop", thread })))
    const work = store.read()
    // The servers may have taken a Stop that never got to this Mac before the link went.
    const cut = threads.flatMap((thread, i) => (answers[i]?.unreached ? [thread] : work.offline ? answers[i]?.unconfirmed ?? [] : []))
    if (cut.length) await import("@/lib/stop-everything").then((m) => m.stopHere(toast, work, code, cut, store.source, before)).catch(() => toast.error("Remy couldn’t confirm that stopped"))
    const left = work.offline ? [] : [...new Set(answers.flatMap((answer) => (answer ? unstopped(work, answer) : [])))]
    if (left.length) toast.error(`Couldn’t confirm ${left.join(", ")} stopped.`)
    return answers.every((answer) => answer && !answer.unreached && !answer.unconfirmed?.length)
  }
}

const atWork = ({ status }: CodeThread) => ["starting", "running", "waiting", "stopping"].includes(status)
/** While Remy's servers can't be reached, a conversation shows as stopped once this Mac stopped it, from wherever he did, and no longer once this Mac is at work on it again. */
export function useStoppedHere(code: CodeClient) {
  const { source } = useStore()
  const { offline, loading } = useWork()
  const on = offline && !loading
  useEffect(() => {
    if (!on) return
    let going: string[] = []
    const look = () => {
      const tasks = code.getSnapshot().threads, was = going
      going = tasks.flatMap((task) => (task.core && atWork(task) ? [task.core] : []))
      source.resumed?.(going)
      const ended = tasks.flatMap(({ core, status, error }) => (core && status === "interrupted" && !error && was.includes(core) && !going.includes(core) ? [core] : []))
      if (ended.length) source.stopping?.()(ended)
    }
    look()
    return code.subscribe(look)
  }, [code, on, source])
}
