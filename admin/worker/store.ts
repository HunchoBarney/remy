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

/** What the dashboard keeps: the audit log, the owner's passkeys, pending WebAuthn challenges and step-up grants. */
export interface Store {
  record(entry: Omit<AuditEntry, "id" | "at">): Promise<void>;
  list(limit: number): Promise<AuditEntry[]>;
  passkeys(): Promise<Passkey[]>;
  addPasskey(passkey: Passkey): Promise<void>;
  setCounter(id: string, counter: number): Promise<void>;
  /** Replaces the session's pending challenge. */
  putChallenge(session: string, challenge: string, kind: ChallengeKind, expires: number): Promise<void>;
  /** The session's pending challenge, deleted as it's read so it works once; null when there's none or it expired. */
  takeChallenge(session: string, now: number): Promise<{ challenge: string; kind: ChallengeKind } | null>;
  grant(session: string, until: number): Promise<void>;
  granted(session: string, now: number): Promise<boolean>;
}
