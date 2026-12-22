import { useEffect, useState } from "react"
import { CalendarDays, CircleDot, Folder, Mail, MessageCircle, NotebookText, SquarePen } from "lucide-react"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { matchingNotes, noteTitle, useNotebook } from "@/bridge/notes"
import { ago, clock as timeOf } from "@/lib/format"
import { openDetail } from "@/lib/detail"
import { useTheme } from "next-themes"
import { useClient, useRemyState } from "@/state"
import { useRun, useWork } from "@/work/store"
import { agentOf, Face, IssueGlyph } from "./bits"
import { areas, arrange, layoutChoice, projectChoice, settingsArea } from "./nav"
import { issuePlace, threadPlace, type Route } from "./route"

export interface Found { id: string; title: string; hint: string; open: () => void }
/** One search over everything, and every command. */
export function Palette({ open, onOpenChange, route, stop, dock, feedback, mail }: { open: boolean; onOpenChange: (open: boolean) => void; route: Route; stop: () => void; dock: () => void; feedback: () => void; mail?: (query: string) => Found[] }) {
  const work = useWork()
  const run = useRun()
  const client = useClient()
  const { resolvedTheme, setTheme } = useTheme()
  const { facts, agenda, feed, turns, learning, appOnly, paused, settings } = useRemyState()
  const { notes } = useNotebook()
  const [query, setQuery] = useState("")
  useEffect(() => { if (!open) setQuery("") }, [open])
  const q = query.trim().toLowerCase()
  const has = (...text: (string | undefined)[]) => Boolean(q) && text.join(" ").toLowerCase().includes(q)
  const then = (fn: () => void) => { onOpenChange(false); fn() }
  const { shown } = arrange(layoutChoice.read())
  const mails = !q ? [] : mail ? mail(q) : feed.filter((f) => has(f.title, f.from?.name, f.snippet)).map((f) => ({ id: f.id, title: f.title, hint: f.from?.name ?? "", open: () => openDetail({ kind: "feed" as const, id: f.id }) }))
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Search Remy" description="Find anything, or run a command" className="sm:max-w-[620px]">
      <Command filter={(value, search, keywords) => (keywords?.length ? 1 : value.toLowerCase().includes(search.trim().toLowerCase()) ? 0.5 : 0)}>
        <CommandInput placeholder="Search or ask Remy" value={query} onValueChange={setQuery} />
        <CommandList className="max-h-[min(440px,60vh)]">
          <CommandEmpty>No matches</CommandEmpty>
          <PaletteGroup heading="Chats and threads" items={work.threads.filter((t) => has(t.title, t.branch, t.pull && "#" + t.pull.number))}>{(t) => <CommandItem key={t.id} value={"thread " + t.id} keywords={[q]} onSelect={() => then(() => route.go(threadPlace(t)))}><Face agent={agentOf(work, t.agent)} size={18} /><span className="truncate">{t.title}</span><CommandShortcut className="tracking-normal">{ago(t.at)}</CommandShortcut></CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Issues and to-dos" items={work.issues.filter((i) => has(i.title, i.key))}>{(i) => <CommandItem key={i.id} value={"issue " + i.id} keywords={[q]} onSelect={() => then(() => route.go(issuePlace(i)))}><IssueGlyph state={i.state} /><span className="truncate">{i.title}</span><CommandShortcut className="tracking-normal">{i.key}</CommandShortcut></CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Mail" items={mails}>{(m) => <CommandItem key={m.id} value={"mail " + m.id} keywords={[q]} onSelect={() => then(m.open)}><Mail /><span className="truncate">{m.title}</span><CommandShortcut className="tracking-normal">{m.hint}</CommandShortcut></CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Bots" items={work.agents.filter((a) => has(a.name, a.role))}>{(a) => <CommandItem key={a.id} value={"bot " + a.id} keywords={[q]} onSelect={() => then(() => route.go({ area: "bots", id: a.id }))}><Face agent={a} size={18} /> {a.name}<CommandShortcut className="truncate pl-6 tracking-normal">{a.role}</CommandShortcut></CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Projects" items={work.projects.filter((p) => has(p.name, p.repo))}>{(p) => <CommandItem key={p.id} value={"project " + p.id} keywords={[q]} onSelect={() => then(() => { projectChoice.set(p.id); route.go({ area: "code" }) })}><Folder /> {p.name}</CommandItem>}</PaletteGroup>
          <PaletteGroup heading="Today" items={agenda.filter((e) => has(e.title, e.place))}>{(e) => <CommandItem key={e.id} value={"event " + e.id} keywords={[q]} onSelect={() => then(() => openDetail({ kind: "event", id: e.id }))}><CalendarDays /><span className="truncate">{e.title}</span><CommandShortcut className="tracking-normal">{timeOf(e.at)}</CommandShortcut></CommandItem>}</PaletteGroup>
          {q && <PaletteGroup heading="Notes" items={matchingNotes(notes, q)}>{(n) => <CommandItem key={n.id} value={"note " + n.id} keywords={[q]} onSelect={() => then(() => route.go({ area: "notes", page: "note", id: n.id }))}><NotebookText /><span className="truncate">{noteTitle(n)}</span></CommandItem>}</PaletteGroup>}
          <PaletteGroup heading="What Remy knows" items={facts.filter((f) => has(f.text))}>{(f) => <CommandItem key={f.id} value={"fact " + f.id} keywords={[q]} onSelect={() => then(() => route.go({ area: "notes", page: "fact", id: f.id }))}><NotebookText /><span className="truncate">{f.text}</span></CommandItem>}</PaletteGroup>
          {q && <CommandGroup heading="Remy"><CommandItem value={"ask " + q} keywords={["ask"]} onSelect={() => then(async () => { const a = await run({ type: "thread.start", text: query.trim(), agent: "remy" }); if (a?.id) route.go({ area: "home", page: "chat", id: a.id }) })}><MessageCircle /><span className="truncate">Ask Remy “{query.trim()}”</span></CommandItem></CommandGroup>}
          <CommandGroup heading="Go to">{[...areas, settingsArea].map(({ area, label, icon: Icon }) => { const at = shown.findIndex((s) => s.area === area); return <CommandItem key={area} value={"go " + label} onSelect={() => then(() => route.go(route.last(area)))}><Icon /> {label}{at >= 0 && <CommandShortcut>⌘{at + 1}</CommandShortcut>}</CommandItem> })}</CommandGroup>
          <CommandGroup heading="Do">
            <CommandItem value="New chat task" onSelect={() => then(() => route.go({ area: "home", page: "new" }))}><SquarePen /> New chat<CommandShortcut>⌘N</CommandShortcut></CommandItem>
            <CommandItem value="Issues list" onSelect={() => then(() => route.go({ area: "code", page: "issues" }))}><CircleDot /> Issues</CommandItem>
            <CommandItem value="Ask Remy about this" onSelect={() => then(dock)}><MessageCircle /> Ask Remy about this<CommandShortcut>⌘J</CommandShortcut></CommandItem>
            {(appOnly ? settings?.talk : settings) && <CommandItem value="Talk to Remy" disabled={paused || (!appOnly && settings?.wake?.on === false)} onSelect={() => then(() => client.send({ type: "voice.start" }, "composer"))}>Talk to Remy</CommandItem>}
            {turns.length > 0 && <CommandItem value="Earlier chats" onSelect={() => then(() => route.go({ area: "home", page: "earlier" }))}>Earlier chats</CommandItem>}
            <CommandItem value={learning ? "Pause learning" : "Resume learning"} onSelect={() => then(() => client.send({ type: "memory.learning", on: !learning }, "learning"))}>{learning ? "Pause learning" : "Resume learning"}</CommandItem>
            <CommandItem value="Toggle appearance dark light" onSelect={() => then(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}>Switch to {resolvedTheme === "dark" ? "light" : "dark"} appearance</CommandItem>
            <CommandItem value="Send feedback" onSelect={() => then(feedback)}>Send feedback</CommandItem>
            <CommandItem value="Stop everything" onSelect={() => then(stop)}>Stop everything<CommandShortcut>⌘.</CommandShortcut></CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
