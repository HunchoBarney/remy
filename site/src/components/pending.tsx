import type { ReactNode } from "react";

/** Copy that waits on an owner decision. It shows on the page on purpose, so
 * nobody reads it as final. */
export function Pending({ children }: { children: ReactNode }) {
  return <mark className="pending">Pending: {children}</mark>;
}

/** The public support inbox isn't approved yet, so no page links to an
 * address that might not be read. */
export function SupportContact() {
  return <Pending>public support inbox</Pending>;
}
