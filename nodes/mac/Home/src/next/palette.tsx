import { useRef, useState, type ReactNode } from "react"
import { CircleDot, Folder, MessageCircle, NotebookText, SquarePen, UserRoundPlus } from "lucide-react"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { ContactSearch } from "@/components/contact-search"
import { EventSearch } from "@/components/event-search"
import { MailSearch } from "@/components/mail-search"
import { PaletteGroup } from "@/components/palette-group"
import { matchingNotes, noteTitle, useNotebook } from "@/bridge/notes"
import { pick } from "@/lib/cursor"
import { ago } from "@/lib/format"
import { useTheme } from "next-themes"
import { useClient, useRemyState } from "@/state"
import { useRun, useWork } from "@/work/store"
import { agentOf, Face, IssueGlyph } from "./bits"
import { areas, arrange, layoutChoice, projectChoice, settingsArea } from "./nav"
import { newContact } from "./contact-edit"
import { issuePlace, newChat, threadPlace, type Route } from "./route"

/** Words that ask something. Those that also start a name or a title need a third word to count. */
const question = (text: string) => /\?$|^(who|what|when|where|why|how|which)\b\S*\s+\S|^(is|are|was|were|am|do|does|did|can|could|will|would|should|have|has)\s+\S+\s+\S/i.test(text)
/** A command shows for the start of any word in it. What was found, and asking, always show. */
const matches = (value: string, search: string, found?: string[]) => (found?.length || (" " + value).toLowerCase().includes(" " + search.trim().toLowerCase()) ? 1 : 0)

/** One search over everything, and every command. */
export function Palette({ open, microphone, onOpenChange, route, stop, dock, feedback, land }: { open: boolean; microphone?: ReactNode; onOpenChange: (open: boolean) => void; route: Route; stop: () => void; dock: () => void; feedback: () => void; land: () => void }) {
  const work = useWork()
  const run = useRun()
  const client = useClient()
  const { resolvedTheme, setTheme } = useTheme()
  const { facts, turns, learning, appOnly, paused, settings } = useRemyState()
  const { notes } = useNotebook()
  const input = useRef<HTMLInputElement>(null)
  const closingWithEnter = useRef(false)
  const [query, setQuery] = useState("")
  // Empty each time it opens, not as it closes, or the whole list flashes up while it goes.
  const [was, setWas] = useState(open)
  if (was !== open) {
    setWas(open)
    if (open) setQuery("")
  }
  const q = query.trim().toLowerCase()
  const has = (...text: (string | undefined)[]) => Boolean(q) && text.join(" ").toLowerCase().includes(q)
  const then = (fn: () => void) => { if (open) pick(() => onOpenChange(false), fn, route.read, land) }
  const typed = useRef("")
  typed.current = open ? query.trim() : ""
  const asking = useRef(new Set<string>())
  /** It closes once the thread has started, unless the box holds other words by then. */
  const ask = async () => {
    const text = typed.current
    if (!text || asking.current.has(text)) return
    asking.current.add(text)
    const a = await run({ type: "thread.start", text, agent: "remy" })
    asking.current.delete(text)
    if (a?.id && typed.current === text) then(() => route.go({ area: "home", page: "chat", id: a.id! }))
  }
  const { shown } = arrange(layoutChoice.read())
  const inPeople = Boolean(work.contacts) && route.read().area === "contacts"
  // The first row is what Enter runs: a command, then what was found. A question goes to Remy, whatever it matches.
  const asks = q && (
    <CommandGroup className={question(q) ? undefined : "sticky bottom-0 border-t bg-popover/60 backdrop-blur-xl"}>
      <CommandItem value="ask" keywords={[q]} onSelect={() => void ask()}><MessageCircle /><span className="truncate">Ask Remy “{query.trim()}”</span><CommandShortcut className="tracking-normal">⌘↵</CommandShortcut></CommandItem>
    </CommandGroup>
  )
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Search Remy" description="Find anything, or run a command" className="sm:max-w-[620px]">
      <Command filter={matches} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) { e.preventDefault(); if (q) void ask() } }}>
        <div
          className="flex items-center"
          onKeyDown={(e) => {
            if (e.key !== "Enter") return
            const button = e.target instanceof HTMLButtonElement ? e.target : null
            if (!e.repeat) closingWithEnter.current = Boolean(button)
            if (!button && !closingWithEnter.current) return
            e.preventDefault()
            e.stopPropagation()
            if (!e.repeat) button?.click()
          }}
          onKeyUp={(e) => { if (e.key === "Enter") closingWithEnter.current = false }}
        >
          <div className="min-w-0 flex-1"><CommandInput ref={input} placeholder="Search or ask Remy" value={query} onValueChange={setQuery} /></div>
          {microphone && (
            <div className="shrink-0 pt-1 pr-1" onClick={() => input.current?.focus()}>
              {microphone}
            </div>
          )}
        </div>
        <CommandList className="max-h-[min(440px,60vh)] scroll-pb-11">
          <CommandEmpty>No matches</CommandEmpty>
          {question(q) && asks}
          <CommandGroup heading="Go to">{[...areas, settingsArea].map(({ area, label, icon: Icon }) => { const at = shown.findIndex((s) => s.area === area); return <CommandItem key={area} value={"go " + label} onSelect={() => then(() => route.go(route.last(area)))}><Icon /> {label}{at >= 0 && <CommandShortcut>⌘{at + 1}</CommandShortcut>}</CommandItem> })}</CommandGroup>
          <CommandGroup heading="Do">
            <CommandItem value="New chat task" onSelect={() => then(() => route.go(newChat))}><SquarePen /> New chat{["home", "settings"].includes(route.read().area) && <CommandShortcut>⌘N</CommandShortcut>}</CommandItem>
            {work.contacts && <CommandItem value="New contact add person" onSelect={() => then(() => route.go(newContact))}><UserRoundPlus /> New contact{inPeople && <CommandShortcut>⌘N</CommandShortcut>}</CommandItem>}
            <CommandItem value="Issues list" onSelect={() => then(() => route.go({ area: "code", page: "issues" }))}><CircleDot /> Issues</CommandItem>
            <CommandItem value="Ask Remy about this" onSelect={() => then(dock)}><MessageCircle /> Ask Remy about this<CommandShortcut>⌘J</CommandShortcut></CommandItem>
            {(appOnly ? settings?.talk : settings) && <CommandItem value="Talk to Remy" disabled={paused || (!appOnly && settings?.wake?.on === false)} onSelect={() => then(() => client.send({ type: "voice.start" }, "composer"))}>Talk to Remy</CommandItem>}
            {turns.length > 0 && <CommandItem value="Earlier chats" onSelect={() => then(() => route.go({ area: "home", page: "earlier" }))}>Earlier chats</CommandItem>}
            <CommandItem value={learning ? "Pause learning" : "Resume learning"} onSelect={() => then(() => client.send({ type: "memory.learning", on: !learning }, "learning"))}>{learning ? "Pause learning" : "Resume learning"}</CommandItem>
            <CommandItem value="Toggle appearance dark light" onSelect={() => then(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}>Switch to {resolvedTheme === "dark" ? "light" : "dark"} appearance</CommandItem>
            <CommandItem value="Send feedback" onSelect={() => then(feedback)}>Send feedback</CommandItem>
            {/* It asks nothing first, so it takes the whole word: "sto" and "every" may be looking for something else. */}
            {(!q || (q.startsWith("stop") && "stop everything".startsWith(q))) && <CommandItem value="Stop everything" onSelect={() => then(stop)}>Stop everything<CommandShortcut>⌘.</CommandShortcut></CommandItem>}
          </CommandGroup>
          <PaletteGroup heading="Chats and threads" items={work.threads.filter((t) => has(t.title, t.branch, t.pull && "#" + t.pull.number))}>{(t) => <CommandItem key={t.id} value={"thread " + t.id} keywords={[q]} onSelect={() => then(() => route.go(threadPlace(t)))}><Face agent={agentOf(work, t.agent)} size={18} /><span className="truncate">{t.title}</span><CommandShortcut className="shrink-0 tracking-normal">{ago(t.at)}</CommandShortcut></CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Issues and to-dos" items={work.issues.filter((i) => has(i.title, i.key))}>{(i) => <CommandItem key={i.id} value={"issue " + i.id} keywords={[q]} onSelect={() => then(() => route.go(issuePlace(i)))}><IssueGlyph state={i.state} /><span className="truncate">{i.title}</span><CommandShortcut className="shrink-0 tracking-normal">{i.key}</CommandShortcut></CommandItem>}</PaletteGroup>
          <MailSearch query={query} run={then} />
          <ContactSearch heading="People" query={query} openContacts={(id) => then(() => { client.contacts.select(id); route.go({ area: "contacts" }) })} />
          <PaletteGroup heading="Bots" items={work.agents.filter((a) => has(a.name, a.role))}>{(a) => <CommandItem key={a.id} value={"bot " + a.id} keywords={[q]} onSelect={() => then(() => route.go({ area: "bots", id: a.id }))}><Face agent={a} size={18} /> {a.name}<CommandShortcut className="truncate pl-6 tracking-normal">{a.role}</CommandShortcut></CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Projects" items={work.projects.filter((p) => has(p.name, p.repo))}>{(p) => <CommandItem key={p.id} value={"project " + p.id} keywords={[q]} onSelect={() => then(() => { projectChoice.set(p.id); route.go({ area: "code" }) })}><Folder /> {p.name}</CommandItem>}</PaletteGroup>
          <EventSearch query={query} run={then} openCalendar={() => route.go({ area: "calendar" })} />
          {q && <PaletteGroup heading="Notes" items={matchingNotes(notes, q)}>{(n) => <CommandItem key={n.id} value={"note " + n.id} keywords={[q]} onSelect={() => then(() => route.go({ area: "notes", page: "note", id: n.id }))}><NotebookText /><span className="truncate">{noteTitle(n)}</span></CommandItem>}</PaletteGroup>}
          <PaletteGroup heading="What Remy knows" items={facts.filter((f) => has(f.text))}>{(f) => <CommandItem key={f.id} value={"fact " + f.id} keywords={[q]} onSelect={() => then(() => route.go({ area: "notes", page: "fact", id: f.id }))}><NotebookText /><span className="truncate">{f.text}</span></CommandItem>}</PaletteGroup>
          {!question(q) && asks}
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
