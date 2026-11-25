import type { ReactNode } from "react"
import { Dialog } from "radix-ui"
import { Info, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

/** The one detail surface: a sheet that slides in over the right of the window, for anything a row opens. */
export function DetailSheet({ open, onOpenChange, container, eyebrow, title, info, children, footer }: { open: boolean; onOpenChange: (open: boolean) => void; container: HTMLElement | null; eyebrow?: ReactNode; title: ReactNode; info?: ReactNode; children?: ReactNode; footer?: ReactNode }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={container}>
        <Dialog.Overlay className="absolute inset-0 z-40 bg-black/[0.06] duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 dark:bg-black/30" />
        <Dialog.Content
          aria-describedby={undefined}
          tabIndex={-1}
          onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).focus() }}
          className="absolute inset-y-2 right-2 z-50 flex w-[392px] max-w-[calc(100%-16px)] flex-col overflow-hidden rounded-sheet border bg-popover text-popover-foreground shadow-[0_12px_48px_-12px_rgb(0_0_0/0.22)] outline-none ease-[cubic-bezier(0.32,0.72,0,1)] data-[state=closed]:animate-out data-[state=closed]:duration-200 data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-right-6 data-[state=open]:animate-in data-[state=open]:duration-300 data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-right-6 motion-reduce:data-[state=closed]:slide-out-to-right-0 motion-reduce:data-[state=open]:slide-in-from-right-0"
        >
          <header className="flex items-start gap-3 px-5 pt-4 pb-1">
            <div className="min-w-0 flex-1">
              {eyebrow && <div className="mb-1.5 flex min-w-0 items-center gap-1.5 text-small text-muted-foreground">{eyebrow}</div>}
              <Dialog.Title className="text-lead font-semibold text-pretty">{title}</Dialog.Title>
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
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-5">{children}</div>
          {footer && <footer className="flex flex-wrap items-center gap-2 border-t px-5 py-3">{footer}</footer>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/** A labelled line inside a detail sheet. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-baseline gap-3 border-b py-2 text-body last:border-b-0">
      <span className="w-20 shrink-0 text-small text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  )
}
