import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react"
import { UserRound } from "lucide-react"
import { CommandItem, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { mailFinder } from "@/lib/contact-mail"
import { findContacts, nameGuests } from "@/lib/contacts"
import { useClient, useRemyState } from "@/state"

export function useDirectory() {
  const { contacts } = useClient()
  const { apps } = useRemyState()
  const data = useSyncExternalStore(contacts.subscribe, contacts.snapshot, contacts.snapshot)
  const { all, named, names, cards, events } = contacts.people(apps)
  return { ...data, people: all, named, addresses: names, cards, events, contacts }
}

export function useNamedGuests<T extends { name: string; email?: string }>(guests: T[]) {
  return nameGuests(guests, useDirectory().addresses)
}

const sources = () => import("@/bridge/contact-sources")

/** Reads what People is made of, so it's all there wherever people are looked for first. */
export function useContactReads(wanted: boolean) {
  const client = useClient()
  const { contacts } = client
  const { apps, connection, settings, features } = useRemyState()
  const macAllowed = settings?.contacts
  useEffect(() => { if (wanted) contacts.openMac(macAllowed) }, [contacts, macAllowed, wanted])
  const meetings = wanted && connection === "online" && apps.some(app => (app.slug === "googlecalendar" || app.slug === "outlook") && app.status === "connected")
  useEffect(() => { if (meetings) void sources().then(m => m.sourcesOf(contacts).loadMeetings()) }, [contacts, meetings])
  useEffect(() => {
    const find = wanted && mailFinder(client)
    if (find) void sources().then(m => m.sourcesOf(contacts).loadSent(find))
  }, [client, contacts, wanted, connection, apps, features])
}

export function ContactSearch({ query, heading = "Contacts", openContacts, fallback }: { query: string; heading?: string; openContacts?: (id: string) => void; fallback?: ReactNode }) {
  const { named: people } = useDirectory()
  const { features } = useRemyState()
  useContactReads(features.includes("core.v1") && query.trim() !== "")
  const matches = useMemo(() => query.trim() ? findContacts(people, query) : [], [people, query])
  if (!query.trim()) return null
  if (!openContacts || !matches.length) return fallback ?? null
  return (<>
    <PaletteGroup heading={heading} items={matches}>
      {(person, index) => (
        <CommandItem key={person.id} value={`contact ${index} ${query}`} keywords={[person.name]} onSelect={() => openContacts(person.mac ? person.ids[0] : person.id)}>
          <UserRound aria-hidden />
          <span className="truncate">{person.name}</span>
          <CommandShortcut className="truncate pl-3 tracking-normal">{person.subtitle}</CommandShortcut>
        </CommandItem>
      )}
    </PaletteGroup>
    {fallback}
  </>)
}
