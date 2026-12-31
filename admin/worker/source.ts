import type { Approvals, DeviceKind, Funnel, FailureGroup, Inbox, Invite, Issued, LiveRun, Overview, Person, Plan, PlanSync, Relink, RequestDetail, RequestRow, System } from "../shared/types.ts";

/** Where the dashboard's data and actions come from: the brain's admin routes, or the preview's fake data. */
export interface Source {
  overview(): Promise<Overview>;
  people(): Promise<Person[]>;
  invites(): Promise<Invite[]>;
  inbox(): Promise<Inbox>;
  invite(name?: string): Promise<Issued>;
  /** A new code for an account: its old code stops working and its devices still signed in are signed out; its home and data stay. */
  reissue(account: string): Promise<Issued>;
  /** Turns the account off, signs out and revokes every install, and deletes its home's data. */
  revoke(account: string): Promise<{ installs: number; failed: number }>;
  /** Signs one install out of a home (the owner's included) and revokes it. */
  revokeInstall(home: string, short: string): Promise<void>;
  /** Binds an install to the owner's home as `kind`, or as whatever its first hello says. */
  bindOwner(install: string, kind?: DeviceKind): Promise<void>;
  /** A one-time code that adds a Mac to the owner's home. */
  ownerCode(): Promise<Issued>;
  /** Requests newest first, filtered; at most 200. */
  /** Requests newest first, filtered, at most 200; null where the brain doesn't report them yet. */
  requests(filter: RequestFilter): Promise<RequestRow[] | null>;
  request(id: string, home?: string): Promise<RequestDetail>;
  failures(): Promise<FailureGroup[] | null>;
  funnel(): Promise<Funnel | null>;
  live(): Promise<LiveRun[] | null>;
  system(): Promise<System>;
  /** Extra allowance for a tester's home today, on top of the beta cap. */
  allowance(home: string, cents: number): Promise<{ extraToday: number }>;
  setPlan(account: string, plan: Plan | null): Promise<PlanSync>;
  /** Devices' approval keys and the passkeys that can trust them; null where the brain doesn't have them yet. */
  approvals(): Promise<Approvals | null>;
  /** Devices that took over a sign-in, newest 50 over 30 days, for one home or all; null where the brain doesn't have them yet. */
  relinks(home?: string): Promise<Relink[] | null>;
  /** The brain's single-use challenge for adding a passkey; `endorse` when it already holds one, whose assertion the add then needs. */
  passkeyChallenge(): Promise<{ nonce: string; challenge: string; endorse: boolean }>;
  /** Adds a passkey the brain checks itself: its attested id and key, the challenge, the site and Touch ID, and after the first an existing passkey's assertion. */
  addPasskey(added: AddedPasskey): Promise<void>;
  /** The brain's single-use challenge for removing a passkey, which one of the brain's passkeys signs. */
  removeChallenge(credential: string): Promise<{ nonce: string; challenge: string }>;
  removePasskey(credential: string, nonce: string, assertion: Assertion): Promise<void>;
  /** The brain's single-use challenge for trusting the pending key of one of the owner's devices. */
  trustChallenge(short: string): Promise<{ nonce: string; challenge: string; keySha256: string; fingerprint: string }>;
  trust(short: string, signed: SignedTrust): Promise<{ fingerprint: string }>;
}

/** A user-verified WebAuthn assertion by one of the brain's passkeys. */
export interface Assertion { credential: string; authenticatorData: string; clientDataJson: string; signature: string }
export interface AddedPasskey { nonce: string; credential: string; key: string; authenticatorData: string; clientDataJson: string; transports: string[]; rp: string; origin: string; assertion?: Assertion }
export interface SignedTrust extends Assertion { nonce: string; keySha256: string }

export interface RequestFilter { outcome?: string; app?: string; reason?: string; home?: string; since?: number }

/** The most extra allowance a tester's home can get in one day, in cents. */
export const MAX_EXTRA_CENTS = 500;

/** A refusal the page can show: `status` for the HTTP reply, `code` for the toast. */
export class SourceError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export const ACCOUNT_ID = /^acct_[0-9a-f]{20}$/;
export const SHORT_INSTALL = /^[0-9a-f]{12}$/;
export const NAME_CHARS = 60;
