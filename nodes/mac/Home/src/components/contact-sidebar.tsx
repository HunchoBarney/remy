import { useMemo, useState } from "react"
import { AppWindow, BookUser, Building2, Check, ChevronDown, Clock3, Pin, Plus, SquareUserRound, UsersRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { AppLogo } from "@/components/app-logo"
import { logoOf } from "@/components/person"
import type { ConnectedApp } from "@/bridge/types"
import { fold, type Contact } from "@/lib/contacts"
import { cn } from "@/lib/utils"

/** What the list shows: everyone, one group, one company ("org:") or one source ("app:"). */
export type Scope = "all" | "recent" | "pinned" | `org:${string}` | `app:${string}`
interface Group { scope: Scope; label: string; count: number }
export interface Groups { main: Group[]; sources: Group[]; companies: Group[] }

const COMPANIES = 8

export const inScope = (scope: Scope, person: Contact, pinned: (person: Contact) => boolean) =>
  scope === "all" ? true
    : scope === "recent" ? Boolean(person.last)
      : scope === "pinned" ? pinned(person)
        : scope.startsWith("org:") ? fold(person.organization) === scope.slice(4)
          : person.apps.includes(scope.slice(4))

export function groupsOf(people: Contact[], pinned: number, recent: number, apps: ConnectedApp[]): Groups {
  const companies = new Map<string, Group>()
  const sources = new Map<string, Group>()
  const names = new Map([["mac", "Mac Contacts"], ["remy", "Remy"], ...apps.map(app => [app.slug, app.name] as const)])
  for (const person of people) {
    if (person.organization) {
      const key = fold(person.organization)
      const group = companies.get(key) ?? { scope: `org:${key}`, label: person.organization, count: 0 }
      companies.set(key, { ...group, count: group.count + 1 })
    }
    for (const app of person.apps) {
      const group = sources.get(app) ?? { scope: `app:${app}`, label: names.get(app) ?? app, count: 0 }
      sources.set(app, { ...group, count: group.count + 1 })
    }
  }
  const bySize = (a: Group, b: Group) => b.count - a.count || a.label.localeCompare(b.label)
  return {
    main: [{ scope: "all", label: "All", count: people.length }, { scope: "recent", label: "Recent", count: recent }, { scope: "pinned", label: "Pinned", count: pinned }],
    sources: [...sources.values()].sort(bySize),
    companies: [...companies.values()].sort(bySize),
  }
}

export const labelOf = (groups: Groups, scope: Scope) => [...groups.main, ...groups.companies, ...groups.sources].find(group => group.scope === scope)?.label ?? "All"

function Icon({ scope }: { scope: Scope }) {
  const Glyph = scope === "all" ? UsersRound : scope === "recent" ? Clock3 : scope === "pinned" ? Pin : scope === "app:mac" ? BookUser : scope === "app:remy" ? SquareUserRound : scope.startsWith("org:") ? Building2 : AppWindow
  if (Glyph === AppWindow) return <AppLogo src={logoOf(scope.slice(4))} name={scope.slice(4)} className="size-4 rounded-[4px]" />
  return <Glyph aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
}

function Entry({ group, active, go }: { group: Group; active: boolean; go: (scope: Scope) => void }) {
  return (
    <button type="button" aria-current={active ? "page" : undefined} title={group.label} onClick={() => go(group.scope)}
      className={cn("flex h-7.5 w-full shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-foreground/80 outline-none focus-visible:ring-2 focus-visible:ring-ring/60", active ? "bg-foreground/[0.08] text-foreground" : "hover:bg-foreground/[0.04]")}>
      <Icon scope={group.scope} />
      <span dir="auto" className="min-w-0 flex-1 truncate">{group.label}</span>
      <span className="text-small text-muted-foreground tabular">{group.count ? group.count.toLocaleString("en-US") : ""}</span>
    </button>
  )
}

function useCompanies(groups: Groups, scope: Scope, all: boolean) {
  return useMemo(() => {
    const top = all ? groups.companies : groups.companies.slice(0, COMPANIES)
    const chosen = groups.companies.find(group => group.scope === scope)
    return chosen && !top.includes(chosen) ? [...top, chosen] : top
  }, [groups, scope, all])
}

export function ContactSidebar({ groups, scope, go, make }: { groups: Groups; scope: Scope; go: (scope: Scope) => void; make?: () => void }) {
  const [all, setAll] = useState(false)
  const companies = useCompanies(groups, scope, all)
  const head = "mt-4 mb-1 px-2.5 text-small font-medium text-muted-foreground"
  return (<>
    {make && <Button variant="pill" title="New contact (⌘N)" data-morph="contact-new" className="mb-2 w-full shrink-0 rounded-full" onClick={make}><Plus /> New contact</Button>}
    <nav aria-label="Contact groups" className="flex min-h-0 flex-col gap-px overflow-y-auto pb-4 [scrollbar-width:none]">
      {groups.main.map(group => <Entry key={group.scope} group={group} active={group.scope === scope} go={go} />)}
      {companies.length > 0 && <h3 className={head}>Companies</h3>}
      {companies.map(group => <Entry key={group.scope} group={group} active={group.scope === scope} go={go} />)}
      {groups.companies.length > COMPANIES && <Button size="xs" variant="ghost" aria-expanded={all} className="mt-0.5 ml-1 w-fit shrink-0 rounded-full text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${(groups.companies.length - COMPANIES).toLocaleString("en-US")} more`}</Button>}
      {groups.sources.length > 0 && <h3 className={head}>Sources</h3>}
      {groups.sources.map(group => <Entry key={group.scope} group={group} active={group.scope === scope} go={go} />)}
    </nav>
  </>)
}

/** The same groups as a menu, where there is no room for the sidebar. */
export function ScopeMenu({ groups, scope, go, className }: { groups: Groups; scope: Scope; go: (scope: Scope) => void; className?: string }) {
  const companies = useCompanies(groups, scope, false)
  const section = (label: string, list: Group[]) => list.length > 0 && (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {list.map(item)}
    </>
  )
  const item = (group: Group) => <DropdownMenuItem key={group.scope} aria-current={group.scope === scope || undefined} onSelect={() => go(group.scope)}><Icon scope={group.scope} /><span className="min-w-0 flex-1 truncate">{group.label}</span>{group.scope === scope && <Check className="size-3.5" />}</DropdownMenuItem>
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={cn("min-w-0 shrink justify-start text-body font-semibold", className)}><span className="truncate">{labelOf(groups, scope)}</span><ChevronDown className="size-3.5 text-muted-foreground" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        {groups.main.map(item)}
        {section("Companies", companies)}
        {section("Sources", groups.sources)}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
