import { fail } from "../protocol.ts";
import type { Remote } from "./projects.ts";

export type Need = "workflows" | "rerun";

interface Token {
  readonly token: string;
  readonly expiresAt: number;
  readonly login: string | undefined;
  readonly needs: readonly Need[];
}

const FRESH_MS = 2 * 60_000;
const WAIT_MS = 30_000;

/** Goes on without `work` once `signal` says so. */
export const orStopped = async <A>(signal: AbortSignal, work: Promise<A>): Promise<A> => {
  let stop!: () => void;
  const stopped = new Promise<never>((_, no) => (stop = () => no(signal.reason)));
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

const keyOf = (host: string, repository: string) => `${host.toLowerCase()}/${repository.toLowerCase()}`;

interface Waiting {
  readonly needs: readonly Need[];
  readonly settled: Promise<Token | string>;
  readonly settle: (answer: Token | string) => void;
}

/** GitHub tokens for one repository each, held in memory only. Asks Swift for one when a repository needs it. */
export class Tokens {
  private readonly held = new Map<string, Token>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly ask: (params: Record<string, unknown>) => void;
  private readonly redact: (token: string) => void;
  private readonly waitMs: number;

  constructor(input: { ask: (params: Record<string, unknown>) => void; redact: (token: string) => void; waitMs?: number }) {
    this.ask = input.ask;
    this.redact = input.redact;
    this.waitMs = input.waitMs ?? WAIT_MS;
  }

  /** Swift's answer, whether or not anything asked for it. */
  give(params: Record<string, unknown>) {
    const { host, repository, token, expiresAt, login, detail } = params;
    if (typeof host !== "string" || typeof repository !== "string") return fail("invalid", "host and repository are required.");
    const key = keyOf(host, repository);
    const waiting = this.waiting.get(key);
    this.waiting.delete(key);
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
      this.held.delete(key);
      waiting?.settle(typeof detail === "string" && detail !== "" ? detail : "Connect GitHub to do this.");
      return;
    }
    this.redact(token);
    const until = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
    const held: Token = {
      token,
      expiresAt: Number.isNaN(until) ? Date.now() + 10 * 60_000 : until,
      login: typeof login === "string" ? login : undefined,
      needs: waiting?.needs ?? this.held.get(key)?.needs ?? [],
    };
    this.held.set(key, held);
    waiting?.settle(held);
  }

  async get(remote: Pick<Remote, "host" | "owner" | "repo">, want: { needs?: readonly Need[]; refused?: boolean } = {}): Promise<string> {
    const repository = `${remote.owner}/${remote.repo}`;
    const key = keyOf(remote.host, repository);
    const needs = want.needs ?? [];
    for (;;) {
      const held = this.held.get(key);
      if (held && !want.refused && held.expiresAt - Date.now() > FRESH_MS && needs.every((need) => held.needs.includes(need))) return held.token;
      const pending = this.waiting.get(key);
      if (pending) {
        const answer = await pending.settled;
        if (typeof answer === "string") return this.missing(answer);
        want = { needs };
        continue;
      }
      if (want.refused) this.held.delete(key);
      const answer = await this.request(remote.host, repository, key, needs, want.refused ? "refused" : held && needs.length === 0 ? "expiring" : "missing");
      return typeof answer === "string" ? this.missing(answer) : answer.token;
    }
  }

  private missing(detail: string): never {
    return fail("authRequired", "GitHub isn't connected for this repository.", { reason: "github", detail });
  }

  private request(host: string, repository: string, key: string, needs: readonly Need[], reason: string): Promise<Token | string> {
    let settle!: (answer: Token | string) => void;
    const settled = new Promise<Token | string>((resolve) => (settle = resolve));
    const timer = setTimeout(() => {
      if (this.waiting.get(key)?.settle === finish) this.waiting.delete(key);
      settle("GitHub didn't answer in time. Try again.");
    }, this.waitMs);
    const finish = (answer: Token | string) => {
      clearTimeout(timer);
      settle(answer);
    };
    this.waiting.set(key, { needs, settled, settle: finish });
    this.ask({ host, repository, reason, ...(needs.length > 0 ? { needs } : {}) });
    return settled;
  }
}
