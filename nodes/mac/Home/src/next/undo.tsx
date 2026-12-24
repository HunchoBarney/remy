import { toast } from "sonner"

/** How long something he removed can still be taken back. */
const UNDO_MS = 6000

/** Says what is going, with Undo. Resolves true when he takes it back, and false once that is over. */
export const takenBack = (words: string) => new Promise<boolean>((resolve) => {
  const notice = toast(<span className="line-clamp-2 wrap-anywhere">{words}</span>, { duration: Infinity, action: { label: "Undo", onClick: () => { clearTimeout(timer); resolve(true) } }, onDismiss: () => resolve(false) })
  const timer = setTimeout(() => { resolve(false); toast.dismiss(notice) }, UNDO_MS)
})
