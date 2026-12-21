import { useMemo, useSyncExternalStore, type ReactNode } from "react"
import { UserRound } from "lucide-react"
import { CommandGroup, CommandItem } from "@/components/ui/command"
import { directory, findContacts } from "@/lib/contacts"
import { useClient, useRemyState } from "@/state"

export function useDirectory() {
  const { contacts } = useClient()
  const { apps } = useRemyState()
  const data = useSyncExternalStore(contacts.subscribe, contacts.snapshot, contacts.snapshot)
  const people = useMemo(() => directory(data.mac, data.work ?? [], apps), [data.mac, data.work, apps])
  return { ...data, people, contacts }
}

export function ContactSearch({ query, openContacts, fallback }: { query: string; openContacts?: () => void; fallback?: ReactNode }) {
  const { people, contacts } = useDirectory()
  if (!query.trim()) return null
  const matches = findContacts(people, query).slice(0, 6)
  if (!openContacts || !matches.length) return fallback ?? null
  return (<>
    <CommandGroup heading="Contacts">
      {matches.map((person, index) => (
        <CommandItem key={person.id} value={`contact ${index} ${query}`} onSelect={() => { contacts.select(person.id); openContacts() }}>
          <UserRound aria-hidden />
          <span className="truncate">{person.name}</span>
          <span className="ml-auto truncate text-meta text-muted-foreground">{person.subtitle}</span>
        </CommandItem>
      ))}
    </CommandGroup>
    {fallback}
  </>)
}
