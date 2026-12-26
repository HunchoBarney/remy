import type { ReactNode } from "react"

export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-6">
      <h2 className="mb-1 flex h-7 items-center px-3 text-small font-medium text-muted-foreground">{title}</h2>
      <div className="divide-y rounded-[16px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)]">{children}</div>
    </section>
  )
}

export function Row({ label, hint, morph, children }: { label: string; hint?: ReactNode; morph?: string; children: ReactNode }) {
  return (
    <div data-morph={morph} className="flex min-h-12 items-center gap-4 px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-body break-words">{label}</p>
        {hint && <p className="mt-0.5 text-small break-words text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  )
}
