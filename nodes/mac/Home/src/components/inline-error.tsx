import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { appear } from "@/lib/motion"
import { CircleAlert, X } from "lucide-react"
import { Button } from "@/components/ui/button"

export function InlineError({ message, onRetry, onDismiss }: { message?: string; onRetry?: () => void; onDismiss?: () => void }) {
  return (
    <AnimatePresence initial={false}>
      {message && (
        <motion.div
          role="alert"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          transition={appear}
          className="overflow-hidden"
        >
          <div className="mt-2 flex items-center gap-2 rounded-lg bg-destructive/8 px-2.5 py-1.5 text-[12px] text-destructive">
            <CircleAlert className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{message}</span>
            {onRetry && <Button size="xs" variant="ghost" className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={onRetry}>Retry</Button>}
            {onDismiss && (
              <button aria-label="Dismiss" onClick={onDismiss} className="grid size-5 place-items-center rounded opacity-70 hover:opacity-100">
                <X className="size-3" />
              </button>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
