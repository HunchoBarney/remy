import type { Inbox, Invite, Issued, Overview, Person } from "../shared/types.ts";

/** Where the dashboard's data and actions come from: the brain's admin routes, or the preview's fake data. */
export interface Source {
  overview(): Promise<Overview>;
  people(): Promise<Person[]>;
  invites(): Promise<Invite[]>;
  inbox(): Promise<Inbox>;
  invite(name?: string): Promise<Issued>;
  /** A new code for an account; its old code stops working, and its home and data stay. */
  reissue(account: string): Promise<Issued>;
  /** Turns the account off, signs out and revokes every install, and deletes its home's data. */
  revoke(account: string): Promise<{ installs: number; failed: number }>;
  /** Signs one install out of a home (the owner's included) and revokes it. */
  revokeInstall(home: string, short: string): Promise<void>;
  /** A one-time code that adds a Mac to the owner's home. */
  ownerCode(): Promise<Issued>;
}

/** A refusal the page can show: `status` for the HTTP reply, `code` for the toast. */
export class SourceError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export const ACCOUNT_ID = /^acct_[0-9a-f]{20}$/;
export const SHORT_INSTALL = /^[0-9a-f]{12}$/;
export const NAME_CHARS = 60;
