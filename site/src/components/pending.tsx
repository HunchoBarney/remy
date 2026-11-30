import type { ReactNode } from "react";
import { siteConfig } from "@/site.config";

/** Copy that waits on an owner decision. It shows on the page on purpose, so
 * nobody reads it as final. */
export function Pending({ children }: { children: ReactNode }) {
  return <mark className="pending">Pending: {children}</mark>;
}

/** The public support inbox from siteConfig.supportEmail. Until the owner
 * approves one, no page links to an address that might not be read. */
export function SupportContact() {
  const email = siteConfig.supportEmail;
  if (!email) return <Pending>public support inbox</Pending>;
  return (
    <a href={`mailto:${email}`} className="underline underline-offset-4">
      {email}
    </a>
  );
}
