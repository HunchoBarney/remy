import type { AuditEntry } from "../shared/types.ts";

/** A passkey the owner registered: its credential id and public key (base64url), and its signature counter. */
export interface Passkey {
  id: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  at: number;
}

export type ChallengeKind = "register" | "authenticate";

/** A WebAuthn challenge waiting for its answer, and the one action it will allow: that action, on that target, with that body (a hash). */
export interface Pending {
  challenge: string;
  kind: ChallengeKind;
  action: string;
  target: string;
  body: string;
}

/** What the dashboard keeps: the audit log, the owner's passkeys, pending WebAuthn challenges and step-up grants. */
export interface Store {
  record(entry: Omit<AuditEntry, "id" | "at">): Promise<void>;
  list(limit: number): Promise<AuditEntry[]>;
  passkeys(): Promise<Passkey[]>;
  addPasskey(passkey: Passkey): Promise<void>;
  /** Makes `passkey` the only one, in one step, so two registrations at once leave exactly one key. */
  replacePasskeys(passkey: Passkey): Promise<void>;
  /** Whether a setup code (its SHA-256) has already registered a passkey; each one works once. */
  enrollUsed(hash: string): Promise<boolean>;
  /** Marks a setup code used, in one step; false when it already was, so two registrations at once can't both use it. */
  claimEnroll(hash: string): Promise<boolean>;
  setCounter(id: string, counter: number): Promise<void>;
  /** Replaces the session's pending challenge, which is for one action on one target. */
  putChallenge(session: string, pending: Pending, expires: number): Promise<void>;
  /** The session's pending challenge, deleted as it's read so it works once; null when there's none or it expired. */
  takeChallenge(session: string, now: number): Promise<Pending | null>;
  /** Ids the owner has dealt with: feedback he marked read, crash reports he has seen. */
  marked(kind: "read" | "seen"): Promise<Set<string>>;
  mark(kind: "read" | "seen", ids: string[]): Promise<void>;
  /** Lets this session do one action on one target with one body (its hash) once, until `until`. */
  grant(session: string, action: string, target: string, body: string, until: number): Promise<void>;
  /** Uses up the matching grant; false when there's none, it expired, it was used or the body differs. */
  consumeGrant(session: string, action: string, target: string, body: string, now: number): Promise<boolean>;
}
