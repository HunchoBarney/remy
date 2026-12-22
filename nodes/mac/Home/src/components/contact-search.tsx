import { useMemo, useSyncExternalStore, type ReactNode } from "react"
import { UserRound } from "lucide-react"
import { CommandItem, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { directory, findContacts } from "@/lib/contacts"
import { useClient, useRemyState } from "@/state"

export function useDirectory() {
  const { contacts } = useClient()
  const { apps } = useRemyState()
  const data = useSyncExternalStore(contacts.subscribe, contacts.snapshot, contacts.snapshot)
  const people = useMemo(() => directory(data.mac, data.work ?? [], apps), [data.mac, data.work, apps])
  return { ...data, people, contacts }
}

export function ContactSearch({ query, openContacts, fallback }: { query: string; openContacts?: (id: string) => void; fallback?: ReactNode }) {
  const { people } = useDirectory()
  if (!query.trim()) return null
  const matches = findContacts(people, query)
  if (!openContacts || !matches.length) return fallback ?? null
  return (<>
    <PaletteGroup heading="Contacts" items={matches}>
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
