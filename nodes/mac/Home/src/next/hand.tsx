import { useRef, useState } from "react"
import { Bot, CircleDot, Folder } from "lucide-react"
import { DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu"
import type { MailWork } from "@/lib/mail"
import type { About } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { agentChoices } from "./bits"
import type { Route } from "./route"

/** Where else in Remy an email can go: into a project as an issue, which then opens, or to one of his bots, who hears nothing until he has said what he wants. */
const handOf = (route: Route, give: (agent: string, mail: MailWork) => void) => function Hand({ mail, onPick }: { mail: MailWork; onPick: (run: () => void) => void }) {
  const work = useWork()
  const run = useRun()
  const making = useRef(false)
  const bots = agentChoices(work).filter(({ value }) => value !== "remy")
  const make = async (project: string) => {
    if (making.current) return
    making.current = true
    const made = await run({ type: "issue.create", title: mail.title, patch: { project, body: "From an email: " + mail.from }, key: crypto.randomUUID() })
    making.current = false
    if (made?.id && route.read().area === "mail") route.go({ area: "code", page: "issues", id: made.id })
  }
  return <>
    {work.projects.length > 0 && (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={work.offline}><CircleDot /> Make issue</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-72 max-w-64 min-w-44 overflow-y-auto">{work.projects.map(({ id, name }) => <DropdownMenuItem key={id} onSelect={() => onPick(() => void make(id))}><Folder /> <span className="truncate">{name}</span></DropdownMenuItem>)}</DropdownMenuSubContent>
      </DropdownMenuSub>
    )}
    {bots.length > 0 && (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={work.offline}><Bot /> Give to</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-72 max-w-64 min-w-44 overflow-y-auto">{bots.map(({ value, label, icon, hint }) => <DropdownMenuItem key={value} onSelect={() => onPick(() => give(value, mail))}>{icon} <span className="truncate">{label}</span>{hint && <span className="ml-auto truncate pl-3 text-small text-muted-foreground">{hint}</span>}</DropdownMenuItem>)}</DropdownMenuSubContent>
      </DropdownMenuSub>
    )}
  </>
}

/** The bot he is giving an email to, for as long as the panel is `open` on that email, and the menu he picks it from. */
export function useGiving(route: Route, about: About | undefined, open: boolean, setOpen: (open: boolean) => void) {
  const [giving, setGiving] = useState<{ agent: string; mail: string }>()
  const [Hand] = useState(() => handOf(route, (agent, { thread }) => { setGiving({ agent, mail: thread }); setOpen(true) }))
  const to = open && about?.kind === "mail" && about.id === giving?.mail ? giving.agent : undefined
  if (giving && !to) setGiving(undefined)
  return { Hand, to }
}
