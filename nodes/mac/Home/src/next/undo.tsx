import { toast } from "sonner"

/** How long something he removed can still be taken back. */
const UNDO_MS = 6000
const waiting: ((undone: boolean) => void)[] = []

/** Says what is going, with Undo, which ⌘Z presses too. Resolves true when he takes it back, and false once that is over, which `over` can make it early. Until its words come only ⌘Z takes it back. */
export const takenBack = (words: string | Promise<string>, over?: AbortSignal) => new Promise<boolean>((resolve) => {
  let hide: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined
  const deferred = typeof words !== "string"
  const end = (undone: boolean) => {
    if (!waiting.includes(end)) return
    waiting.splice(waiting.indexOf(end), 1)
    clearTimeout(timer)
    window.removeEventListener("keydown", key)
    window.removeEventListener("input", type, true)
    hide?.()
    resolve(undone)
  }
  // One that can end early, or gets its words late, may come when he is typing already
  const typing = () => Boolean(over && document.activeElement?.closest("input, textarea, [contenteditable]"))
  let typed = typing()
  const type = () => { typed = true }
  const key = (e: KeyboardEvent) => {
    if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.defaultPrevented || waiting.at(-1) !== end) return
    // In a field it takes back what he typed since.
    if (typed && (e.target as Element).closest?.("input, textarea, [contenteditable]")) return
    e.preventDefault()
    end(true)
  }
  const say = (words: string) => {
    if (!waiting.includes(end)) return
    typed ||= typing()
    const notice = toast(<span className="line-clamp-2 wrap-anywhere">{words}</span>, { duration: Infinity, action: { label: "Undo", onClick: () => end(true) }, onDismiss: () => end(false) })
    const dismiss = () => { toast.dismiss(notice) }
    if (deferred) {
      let ended = false
      hide = () => { ended = true }
      setTimeout(() => {
        hide = dismiss
        if (ended) dismiss()
      })
    } else hide = dismiss
    timer = setTimeout(() => end(false), UNDO_MS)
  }
  over?.addEventListener("abort", () => end(false))
  waiting.push(end)
  window.addEventListener("keydown", key)
  window.addEventListener("input", type, true)
  if (typeof words === "string") say(words)
  else void words.then(say)
})
