import { toast } from "sonner"

/** How long something he removed can still be taken back. */
const UNDO_MS = 6000
const waiting: ((undone: boolean) => void)[] = []

/** Says what is going, with Undo, which ⌘Z presses too. Resolves true when he takes it back, and false once that is over, which `over` can make it early. Without words only ⌘Z takes it back, until `over`. */
export const takenBack = (words: string | false, over?: AbortSignal) => new Promise<boolean>((resolve) => {
  const end = (undone: boolean) => {
    if (!waiting.includes(end)) return
    waiting.splice(waiting.indexOf(end), 1)
    clearTimeout(timer)
    window.removeEventListener("keydown", key)
    window.removeEventListener("input", type, true)
    if (words) toast.dismiss(notice)
    resolve(undone)
  }
  // One that can end early may come once a save is answered, when he may be typing already
  let typed = Boolean(over && document.activeElement?.closest("input, textarea, [contenteditable]"))
  const type = () => { typed = true }
  const key = (e: KeyboardEvent) => {
    if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.defaultPrevented || waiting.at(-1) !== end) return
    // In a field it takes back what he typed since.
    if (typed && (e.target as Element).closest?.("input, textarea, [contenteditable]")) return
    e.preventDefault()
    end(true)
  }
  const notice = words ? toast(<span className="line-clamp-2 wrap-anywhere">{words}</span>, { duration: Infinity, action: { label: "Undo", onClick: () => end(true) }, onDismiss: () => end(false) }) : undefined
  const timer = words ? setTimeout(() => end(false), UNDO_MS) : undefined
  over?.addEventListener("abort", () => end(false))
  waiting.push(end)
  window.addEventListener("keydown", key)
  window.addEventListener("input", type, true)
})
