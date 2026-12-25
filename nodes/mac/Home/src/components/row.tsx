import { createContext, useContext, type ComponentProps, type ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import type { Detail } from "@/lib/detail"
import { cn } from "@/lib/utils"
import { Button } from "./ui/button"
import { PressRow, RowActions } from "./press-row"

/** The new app's window, where every list is made of the parts below. Without it, in today's app, they keep the look they have. */
export const NewRows = createContext<HTMLElement | null | undefined>(undefined)
export const useNewRows = () => useContext(NewRows) !== undefined

/** The one way to the rest of a list. */
export const All = ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
  <button data-live onClick={onClick} className="-mr-1 flex h-6 shrink-0 items-center gap-0.5 rounded px-1 text-small font-medium text-muted-foreground tabular outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{children}<ChevronRight className="size-3.5" aria-hidden /></button>
)

/** A list's name, and at most what he can do with the whole list. */
export const Heading = ({ title, action, className }: { title: string; action?: ReactNode; className?: string }) => (
  <div className={cn("mb-1.5 flex min-h-6 flex-wrap items-center justify-between gap-x-2 px-3.5", className)}>
    <h2 className="text-lead font-semibold">{title}</h2>
    {action}
  </div>
)

/** Rows on one surface, with a line between them. It goes with its last row. */
export const Rows = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div data-rows className={cn("@container overflow-hidden rounded-[14px] bg-card", className)}><div className="-mt-px">{children}</div></div>
)

/** A card's own place among the rows, for what is more than a row can say: no edge or fill of its own. */
export const ROW_CARD = "shared-row px-3.5 py-3"

/** A name and its rows. `plain` leaves out the surface, for a list in a narrow column. */
export const Group = ({ title, action, plain, children, className }: { title: string; action?: ReactNode; plain?: boolean; children: ReactNode; className?: string }) => (
  <section aria-label={title} className={className}>
    <Heading title={title} action={action} />
    {plain ? children : <Rows>{children}</Rows>}
  </section>
)

/** Short facts on one line. One that has no room for all of it isn't there at all, so none is ever cut in half; only the first may be, when it is longer than the line. */
export function Fits({ parts, dot = true, className }: { parts: (ReactNode | false | undefined)[]; dot?: boolean; className?: string }) {
  const there = parts.filter((part) => part !== undefined && part !== false && part !== "" && part !== null)
  if (!there.length) return null
  return (
    <span className={cn("flex h-[1lh] min-w-0 flex-wrap overflow-hidden", className)}>
      {there.map((part, i) => <span key={i} className={cn("max-w-full", i ? "whitespace-pre" : "truncate")}>{i > 0 && (dot ? " · " : " ")}{part}</span>)}
    </span>
  )
}

/** What a row does, always the same size and in the same place. */
export const RowButton = ({ className, variant = "pill", ...props }: ComponentProps<typeof Button>) => <Button size="sm" variant={variant} className={cn("min-w-[68px] rounded-full px-3", className)} {...props} />

/** The last row of a list that is longer than what it shows: how many more, and what they are. */
export const MoreRow = ({ hidden, open, onToggle, about }: { hidden: number; open: boolean; onToggle: () => void; about?: string }) => hidden > 0 && (
  <button data-live aria-expanded={open} onClick={onToggle} className="shared-row flex min-h-[34px] w-full items-center gap-3 pr-3.5 pl-[3.625rem] text-left text-small text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset">
    <span className="font-medium text-foreground tabular">{open ? "Show fewer" : `Show ${hidden} more`}</span>
    {!open && about && <Fits parts={[about]} className="flex-1 tabular" />}
  </button>
)

/** Something without a face of its own, where a face would be. */
export const Mark = ({ children }: { children: ReactNode }) => <span className="grid size-8 place-items-center rounded-full bg-muted text-muted-foreground [&_svg]:size-4">{children}</span>

/**
 * The one row: a picture, what it is, who and when, the words it is about, and on the right what he can do, always in the
 * same places. `slim` is one line. `about` is a list of facts, of which those that fit are shown, or a line of its own.
 */
export function Row({ lead, title, label, about, words, whole, end, actions, wide, more, detail, morph, onPress, slim, children, className }: {
  lead: ReactNode
  title: ReactNode
  /** What a screen reader calls the row, when its title isn't plain text. Empty, it reads out all that the row shows. */
  label?: string
  about?: ReactNode[] | ReactNode
  words?: ReactNode
  /** Every word of the title and of `words`, for what he can say yes to from here. */
  whole?: boolean
  end?: ReactNode
  actions?: ReactNode
  /** The actions are wide, so in a narrow list they go under the words instead of squeezing them. */
  wide?: boolean
  /** Less common things to do, which come when he points at the row or gets to it with the keys. */
  more?: ReactNode
  detail?: NonNullable<Detail>
  morph?: string
  onPress?: () => void
  slim?: boolean
  /** Under the words, for what needs the width. */
  children?: ReactNode
  className?: string
}) {
  const facts = Array.isArray(about) ? <Fits parts={about} /> : about
  return (
    <PressRow label={label ?? (typeof title === "string" ? title : "")} detail={detail} morph={morph} onPress={onPress} style={{ borderRadius: 0 }}
      className={cn("shared-row items-center gap-3 px-3.5 hover:bg-(--row) active:bg-(--row) focus-visible:ring-inset", slim ? "min-h-[38px] py-1.5" : "min-h-[52px] py-2", wide && "@max-[440px]:flex-wrap @max-[440px]:gap-y-1.5", className)}>
      <span className={cn("grid w-8 shrink-0 place-items-center", !slim && "self-start")}>{lead}</span>
      <div className="min-w-0 flex-1">
        {slim ? <div className="text-body">{title}</div> : <p className={cn("text-body font-medium wrap-anywhere text-pretty", !whole && "line-clamp-2")}>{title}</p>}
        {facts && <div className="text-small text-muted-foreground tabular">{facts}</div>}
        {words && <p className={cn("mt-0.5 text-small text-pretty wrap-anywhere", whole ? "whitespace-pre-line" : "line-clamp-2")}>{words}</p>}
        {children}
      </div>
      {end && <span className="shrink-0 text-small whitespace-nowrap text-muted-foreground tabular">{end}</span>}
      {(actions || more) && (
        <RowActions className={cn(actions ? "gap-1.5" : "-ml-3 w-0", wide && "@max-[440px]:basis-full @max-[440px]:pl-11")}>
          {more && <span className={cn("absolute right-full flex items-center gap-0.5 rounded-full bg-(--row) pl-1 opacity-0 shadow-[0_0_0_4px_var(--row)] transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 empty:hidden", wide && "@max-[440px]:static @max-[440px]:order-last")}>{more}</span>}
          {actions}
        </RowActions>
      )}
    </PressRow>
  )
}

/** What a slim row says on its one line: its name in a column of its own, or as long as it is, and then the rest as far as it fits. */
export const SlimWords = ({ name, strong, column, rest }: { name: string; strong?: boolean; column?: boolean; rest: (ReactNode | false | undefined)[] }) => (
  <span className="flex gap-3">
    <span className={cn("truncate", column ? "w-[min(24cqi,150px)] shrink-0" : "max-w-full shrink-0", strong && "font-semibold")}>{name}</span>
    <Fits parts={rest} dot={false} className="flex-1" />
  </span>
)
