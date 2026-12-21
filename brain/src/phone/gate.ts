import type { Sql } from "../memory.ts";

/**
 * Who may talk to Remy on the phone. Caller ID can be faked, so his number only earns the question: the caller still
 * types a PIN he set in the app. Until then nothing he said, owns or asked for is loaded, and no audio leaves for the
 * voice model. Too many wrong PINs lock incoming calls; Remy then calls his real number back, which a faked caller
 * never receives.
 */

export const PIN = /^\d{6,10}$/;
export const TRIES_PER_CALL = 3;
/** Wrong PINs that lock incoming calls, and for how long they count. */
export const TRIES_BEFORE_LOCK = 5;
export const TRY_WINDOW_MS = 60 * 60_000;
export const LOCK_MS = 60 * 60_000;
/** Calls one number may start in a window before Remy stops answering it. */
export const CALLS_PER_WINDOW = 6;
export const CALL_WINDOW_MS = 10 * 60_000;
/** Web Crypto on Workers allows at most this many. The server's own secret, not the count, is what protects a short PIN if the database leaks. */
const ROUNDS = 100_000;

export interface PinHash { salt: string; hash: string; length: number }

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const encoder = new TextEncoder();

async function derive(pin: string, salt: string, secret: string): Promise<string> {
  const pepper = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mixed = await crypto.subtle.sign("HMAC", pepper, encoder.encode(`remy-phone-pin-v1\n${pin}`));
  const key = await crypto.subtle.importKey("raw", mixed, "PBKDF2", false, ["deriveBits"]);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations: ROUNDS }, key, 256)));
}

/** A PIN someone would guess first: one digit repeated, a run up or down, a repeated pair or triple, or a year twice over. */
export function weakPin(pin: string): boolean {
  if (!PIN.test(pin)) return true;
  const steps = [...pin].slice(1).map((digit, i) => (Number(digit) - Number(pin[i]) + 10) % 10);
  return new Set(steps).size === 1 && [0, 1, 9].includes(steps[0]) || /^(\d{1,3})\1+$/.test(pin) || /^(?:19|20)\d\d(?:19|20)\d\d$/.test(pin);
}

export async function hashPin(pin: string, secret: string): Promise<PinHash> {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await derive(pin, salt, secret), length: pin.length };
}

export async function checkPin(pin: string, stored: PinHash, secret: string): Promise<boolean> {
  const given = await derive(pin, stored.salt, secret);
  let difference = given.length ^ stored.hash.length;
  for (let i = 0; i < given.length; i++) difference |= given.charCodeAt(i) ^ stored.hash.charCodeAt(i);
  return difference === 0;
}

/** The counts that outlast a call and a restart. Numbers are kept only as long as they count. */
export class Gate {
  private readonly sql: Sql;
  private readonly now: () => number;
  constructor(sql: Sql, now: () => number = Date.now) {
    this.sql = sql;
    this.now = now;
    sql.exec("CREATE TABLE IF NOT EXISTS phone_tries (at INTEGER NOT NULL, kind TEXT NOT NULL, number TEXT NOT NULL)");
  }

  private count(kind: string, since: number, number?: string): number {
    const rows = number === undefined ? this.sql.exec("SELECT COUNT(*) AS n FROM phone_tries WHERE kind = ? AND at > ?", kind, since)
      : this.sql.exec("SELECT COUNT(*) AS n FROM phone_tries WHERE kind = ? AND at > ? AND number = ?", kind, since, number);
    return Number(rows.toArray()[0].n);
  }

  private add(kind: string, number: string): void {
    this.sql.exec("DELETE FROM phone_tries WHERE at <= ?", this.now() - 24 * 60 * 60_000);
    this.sql.exec("INSERT INTO phone_tries (at, kind, number) VALUES (?, ?, ?)", this.now(), kind, number);
  }

  /** Counts a call from `number`; false once it has called too often. */
  called(number: string): boolean {
    if (this.count("call", this.now() - CALL_WINDOW_MS, number) >= CALLS_PER_WINDOW) return false;
    this.add("call", number);
    return true;
  }

  /** Counts a wrong PIN before it's checked, so hanging up mid-check can't earn a free guess; `right` takes it back. */
  tried(number: string): void {
    this.add("try", number);
  }

  /** He proved it's him. With the number he called from, its calls no longer count either, so a bad line never stops him calling again. */
  right(number?: string): void {
    this.sql.exec("DELETE FROM phone_tries WHERE kind IN ('try', 'lock')");
    if (number) this.sql.exec("DELETE FROM phone_tries WHERE kind = 'call' AND number = ?", number);
  }

  /** When incoming calls open again, or undefined when they're open. */
  lockedUntil(): number | undefined {
    const locked = this.sql.exec("SELECT MAX(at) AS at FROM phone_tries WHERE kind = 'lock'").toArray()[0]?.at;
    if (locked && Number(locked) + LOCK_MS > this.now()) return Number(locked) + LOCK_MS;
    const since = Math.max(this.now() - TRY_WINDOW_MS, Number(locked ?? 0));
    if (this.count("try", since) < TRIES_BEFORE_LOCK) return undefined;
    this.add("lock", "");
    return this.now() + LOCK_MS;
  }

  /** Whether Remy may call him back about a lock now: once per 15 minutes and three times a day, so a faked caller can't make his phone ring on. */
  callBack(): boolean {
    if (this.count("back", this.now() - 15 * 60_000) || this.count("back", this.now() - 24 * 60 * 60_000) >= 3) return false;
    this.add("back", "");
    return true;
  }
}
