import { memo, type ReactNode } from "react"
import { ContextMenu } from "radix-ui"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { atWork } from "@/work/model"
import { useWork } from "@/work/store"
import { arrange, layoutChoice, move, settingsArea, type AreaInfo } from "./nav"
import { useNeedsCount } from "./calls"
import { usePlace, type Area, type Route } from "./route"

export const RAIL = 72
const row = "flex h-7 items-center rounded-md px-2 text-body outline-none data-disabled:opacity-40 data-highlighted:bg-muted"

function AreaMenu({ area, children }: { area: Area; children: ReactNode }) {
  const layout = layoutChoice.use()
  const { shown, hidden } = arrange(layout)
  const at = shown.findIndex((p) => p.area === area)
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="z-50 min-w-44 rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10">
          <ContextMenu.Item className={row} disabled={at === 0} onSelect={() => layoutChoice.set(move(layout, area, -1))}>Move up</ContextMenu.Item>
          <ContextMenu.Item className={row} disabled={at === shown.length - 1} onSelect={() => layoutChoice.set(move(layout, area, 1))}>Move down</ContextMenu.Item>
          <ContextMenu.Item className={row} disabled={shown[at]?.keep} onSelect={() => layoutChoice.set({ ...layout, hidden: [...layout.hidden, area] })}>Hide</ContextMenu.Item>
          {hidden.length > 0 && <ContextMenu.Separator className="my-1 h-px bg-border" />}
          {hidden.map((p) => <ContextMenu.Item key={p.area} className={row} onSelect={() => layoutChoice.set({ ...layout, hidden: layout.hidden.filter((v) => v !== p.area) })}>Show {p.label}</ContextMenu.Item>)}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  )
}

const AreaButton = memo(function AreaButton({ info: { area, label, icon: Icon }, at, current, count, running, route }: { info: AreaInfo; at?: number; current: boolean; count?: number; running?: boolean; route: Route }) {
  const node = (
    <button onClick={() => route.enter(area)} aria-current={current ? "page" : undefined} aria-label={label} aria-description={count ? count + " new" : undefined}
      className="group/area relative flex h-[46px] w-full shrink-0 flex-col items-center justify-center gap-[3px] rounded-xl text-sidebar-foreground/75 outline-none transition-colors hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/60 aria-[current=page]:text-sidebar-foreground [@media(max-height:600px)]:h-9">
      {current && <span className="nav-pill absolute inset-0 rounded-xl bg-sidebar-accent" />}
      <span className="relative transition-transform group-active/area:scale-90">
        <Icon className="size-[18px]" strokeWidth={current ? 2.1 : 1.75} />
        {count ? <span data-passing className="absolute -top-1.5 left-3 grid h-[15px] min-w-[15px] place-items-center rounded-full bg-coral px-[3.5px] text-[9.5px] leading-none font-semibold text-white tabular">{count > 99 ? "99" : count}</span>
          : running && <span data-passing role="img" aria-label="Working" className="work-pulse absolute -top-0.5 -right-1 size-[7px] rounded-full bg-blue shadow-[0_0_0_1.5px_var(--background)]" />}
      </span>
      <span className={cn("relative text-[10.5px] leading-3 [@media(max-height:600px)]:hidden", current ? "font-semibold" : "font-medium")}>{label}</span>
    </button>
  )
  return at ? <Tooltip><TooltipTrigger asChild><span className="contents"><AreaMenu area={area}>{node}</AreaMenu></span></TooltipTrigger><TooltipContent side="right">{label}  ⌘{at}</TooltipContent></Tooltip> : node
})

/** The areas, always in the same place. A dot says work is running there; a number says how much there needs him. */
export function Rail({ route, unread: given }: { route: Route; unread: Partial<Record<Area, number>> }) {
  const work = useWork()
  const unread: Partial<Record<Area, number>> = { ...given, home: useNeedsCount(), code: work.requests.filter((r) => !r.closed && work.threads.find((t) => t.id === r.thread)?.project).length }
  const place = usePlace(route)
  const { shown } = arrange(layoutChoice.use())
  const running: Partial<Record<Area, boolean>> = {
    home: work.threads.some((t) => !t.project && atWork(work, t)),
    code: work.threads.some((t) => t.project && atWork(work, t)),
    bots: work.threads.some((t) => t.agent !== "remy" && atWork(work, t)),
  }
  const button = (info: AreaInfo, at?: number) => <AreaButton key={info.area} {...{ info, at, route }} current={place.area === info.area} count={unread[info.area]} running={running[info.area]} />
  return (
    <nav aria-label="Areas" className="flex shrink-0 flex-col gap-0.5 px-2 pb-3" style={{ width: RAIL }}>
      {shown.map((a, i) => button(a, i + 1))}
      <div className="flex-1" />
      {button(settingsArea)}
    </nav>
  )
}
