import { useLayoutEffect, useRef, type ReactNode } from "react"
import { Dialog } from "radix-ui"
import { motion, useReducedMotionConfig } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { Info, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { morphSource } from "@/lib/detail"
import { appear, quick } from "@/lib/motion"
import { cn } from "@/lib/utils"

/** The one detail surface: a card centred over a dimmed, blurred window that grows out of the row that opened it. Esc or a click outside closes it. */
export function DetailCard({ open, onOpenChange, container, layoutId, eyebrow, title, info, children, aside, footer, size }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  container: HTMLElement | null
  layoutId: string
  eyebrow?: ReactNode
  title: ReactNode
  info?: ReactNode
  children?: ReactNode
  aside?: ReactNode
  footer?: ReactNode
  /** sm: a card for a short flow rather than a document. */
  size?: "sm"
}) {
  const reduce = useReducedMotionConfig()
  const card = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  // It grows evenly, a little, out from the row: matching the row's own shape would squash the words on the way.
  useLayoutEffect(() => {
    const el = card.current
    const row = open && morphSource(layoutId)
    if (!el || !row) return
    const at = el.getBoundingClientRect()
    const x = row.left + row.width / 2 - (at.left + at.width / 2) + el.offsetWidth / 2
    const y = row.top + row.height / 2 - (at.top + at.height / 2) + el.offsetHeight / 2
    el.style.transformOrigin = `${x}px ${y}px`
  }, [open, layoutId])
  const away = { opacity: 0, transform: reduce ? "none" : "scale(0.94)" }
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount container={container}>
            <Dialog.Overlay forceMount asChild>
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: quick }} transition={appear} className="absolute inset-0 z-40 bg-black/[0.18] backdrop-blur-[6px] dark:bg-black/45" />
            </Dialog.Overlay>
            <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center p-6">
              <Dialog.Content
                forceMount
                asChild
                aria-describedby={undefined}
                onEscapeKeyDown={(e) => { if ((e.target as Element | null)?.closest?.("[data-keeps-escape]")) e.preventDefault() }}
                onOpenAutoFocus={(e) => {
                  e.preventDefault()
                  const active = document.activeElement
                  opener.current = active instanceof HTMLElement && active !== document.body ? active : null
                  ;(e.currentTarget as HTMLElement).focus()
                }}
                onCloseAutoFocus={(e) => {
                  e.preventDefault()
                  if (document.activeElement !== document.body) return
                  const row = document.querySelector<HTMLElement>(`[data-morph="${CSS.escape(layoutId)}"]`)
                  const next = opener.current?.isConnected ? opener.current : row
                  next?.focus({ preventScroll: true })
                }}
              >
                <motion.div
                  ref={card}
                  initial={away}
                  animate={{ opacity: 1, transform: reduce ? "none" : "scale(1)" }}
                  exit={{ ...away, transition: quick }}
                  transition={{ ...appear, opacity: quick }}
                  style={{ borderRadius: 18 }}
                  tabIndex={-1}
                  data-detail-card
                  className={cn(
                    "pointer-events-auto relative flex max-h-full w-full flex-col overflow-hidden border bg-popover text-popover-foreground shadow-[0_24px_80px_-20px_rgb(0_0_0/0.35),0_2px_8px_-2px_rgb(0_0_0/0.08)] outline-none",
                    aside ? "max-w-[820px]" : size === "sm" ? "max-w-[480px]" : "max-w-[600px]"
                  )}
                >
                  <div className="flex min-h-0 flex-1 flex-col">
                    <header className={"flex items-start gap-3 px-6 pt-5 pb-2"}>
                      <div className="min-w-0 flex-1">
                        {eyebrow && <div className="mb-1.5 flex min-w-0 items-center gap-1.5 text-small text-muted-foreground">{eyebrow}</div>}
                        <Dialog.Title className="text-[19px] leading-[25px] font-semibold tracking-[-0.01em] wrap-anywhere text-pretty">{title}</Dialog.Title>
                      </div>
                      {info && (
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button size="icon-sm" variant="ghost" aria-label="Why" className="-mt-0.5 -mr-1 rounded-full text-muted-foreground"><Info /></Button>
                          </PopoverTrigger>
                          <PopoverContent align="end" className="w-64 p-3 text-small text-pretty">{info}</PopoverContent>
                        </Popover>
                      )}
                      <Dialog.Close asChild>
                        <Button size="icon-sm" variant="ghost" aria-label="Close" className="-mt-0.5 -mr-2 rounded-full text-muted-foreground"><X /></Button>
                      </Dialog.Close>
                    </header>
                    {aside ? (
                      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_248px]">
                        <div className="min-h-0 overflow-y-auto px-6 pt-2 pb-6">{children}</div>
                        <aside className="min-h-0 space-y-5 overflow-y-auto border-l bg-muted/35 px-4 pt-3 pb-6">{aside}</aside>
                      </div>
                    ) : (
                      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-2 pb-6">
                        {children}
                      </div>
                    )}
                    {footer && <footer className="flex flex-wrap items-center gap-2 border-t px-6 py-3">{footer}</footer>}
                  </div>
                </motion.div>
              </Dialog.Content>
            </div>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  )
}

/** A labelled line inside a detail card. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-baseline gap-3 py-1.5 text-body">
      <span className="w-16 shrink-0 text-small text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  )
}

/** A small heading over one group in a card's side column. */
export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mb-1.5 text-meta font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  )
}
