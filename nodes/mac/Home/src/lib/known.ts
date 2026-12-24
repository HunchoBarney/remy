import { useCallback, useSyncExternalStore } from "react"
import { asSaved } from "@/lib/contacts"
import { useClient } from "@/state"

type Named = Parameters<typeof asSaved>[0]

/** Names people as he saved them, wherever a sender is shown. */
export function useKnown() {
  const { contacts } = useClient()
  const names = useSyncExternalStore(contacts.subscribe, contacts.savedNames, contacts.savedNames)
  return useCallback(<T extends Named | undefined>(person: T) => (person && asSaved(person, names)) as T, [names])
}
