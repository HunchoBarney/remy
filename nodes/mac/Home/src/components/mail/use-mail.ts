import { useSyncExternalStore } from "react"
import { MailDesk, type MailState } from "@/bridge/mail"
import { useClient } from "@/state"

export const useDesk = (): MailDesk => useClient().mail.start(MailDesk)

/** One part of Mail's state. What `pick` answers has to be the same object until it changes. */
export function useMail<T>(pick: (state: MailState, desk: MailDesk) => T): T {
  const desk = useDesk()
  const read = () => pick(desk.snapshot(), desk)
  return useSyncExternalStore(desk.subscribe, read, read)
}
