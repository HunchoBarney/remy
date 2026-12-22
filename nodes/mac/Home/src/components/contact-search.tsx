import { useMemo, useSyncExternalStore, type ReactNode } from "react"
import { UserRound } from "lucide-react"
import { CommandItem, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { findContacts } from "@/lib/contacts"
import { useClient, useRemyState } from "@/state"

export function useDirectory() {
  const { contacts } = useClient()
  const { apps } = useRemyState()
  const data = useSyncExternalStore(contacts.subscribe, contacts.snapshot, contacts.snapshot)
  const { all, events } = contacts.people(apps)
  return { ...data, people: all, events, contacts }
}

export function ContactSearch({ query, heading = "Contacts", openContacts, fallback }: { query: string; heading?: string; openContacts?: (id: string) => void; fallback?: ReactNode }) {
  const { people } = useDirectory()
  const matches = useMemo(() => query.trim() ? findContacts(people, query) : [], [people, query])
  if (!query.trim()) return null
  if (!openContacts || !matches.length) return fallback ?? null
  return (<>
    <PaletteGroup heading={heading} items={matches}>
      {(person, index) => (
        <CommandItem key={person.id} value={`contact ${index} ${query}`} keywords={[person.name]} onSelect={() => openContacts(person.id)}>
          <UserRound aria-hidden />
          <span className="truncate">{person.name}</span>
          <CommandShortcut className="truncate pl-3 tracking-normal">{person.subtitle}</CommandShortcut>
        </CommandItem>
      )}
    </PaletteGroup>
    {fallback}
  </>)
}
