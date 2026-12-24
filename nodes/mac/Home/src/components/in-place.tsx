import { Children, useContext, useMemo, type ReactNode } from "react"
import { AnimatePresence as Presence, PresenceContext, type AnimatePresenceProps } from "motion/react"

const here = { id: "", isPresent: true, register: () => () => {} }

/** What is inside stays as it was when its page is hidden and shown again. Without it Motion plays every entrance again, so rows grow from nothing each time he comes back. */
export function InPlace({ children }: { children: ReactNode }) {
  const presence = useContext(PresenceContext)
  const value = useMemo(() => ({ ...(presence ?? here), keepValuesOnRemount: true }), [presence])
  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>
}

/** Motion's AnimatePresence gives each child a presence of its own, so each one is told to stay in place too. */
export function AnimatePresence({ children, ...props }: AnimatePresenceProps & { children?: ReactNode }) {
  return <Presence {...props}>{Children.map(children, (child) => child ? <InPlace>{child}</InPlace> : null)}</Presence>
}
