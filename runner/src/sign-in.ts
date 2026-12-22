import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** What a computer that joined keeps, each half in a file of its own: the runner's for its socket, the gateway's for Git. */
export interface SignIn { brain: string; runner: string; secret: string; name: string; kind: "pc" | "cloud" }

export const readSignIn = (file: string): SignIn => JSON.parse(readFileSync(file, "utf8"));
export const bearer = ({ runner, secret }: SignIn) => `Bearer ${runner}.${secret}`;

/** What the Brain answers to a sign-in tried without a socket: 426 when it is good, 401 when he removed the computer. Undefined when it can't be reached. */
export const knows = (signIn: SignIn): Promise<number | undefined> =>
  fetch(`${signIn.brain}/v1/runner`, { headers: { authorization: bearer(signIn) }, signal: AbortSignal.timeout(15_000) }).then(({ status }) => status, () => undefined);

const WRONG: Record<string, string> = {
  unknown_code: "That code isn't right.",
  used_up: "That code was used already, or its ten minutes are over.",
  rate_limited: "Too many tries. Wait a minute.",
};

/**
 * Trades a code from Remy for a sign-in (docs/core-protocol.md, "Adding a computer that only runs work"). The secrets
 * are made here and only their hashes leave. An answer that got lost is asked for again with the same ones.
 */
export async function join(brain: string, code: string, name: string, kind: SignIn["kind"], tries = 4): Promise<{ runner: SignIn; gateway: SignIn }> {
  const [secret, git] = [0, 1].map(() => randomBytes(32).toString("base64url")) as [string, string];
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const body = JSON.stringify({ code, name, kind, key: hash(secret), git: hash(git) });
  for (let left = tries; ; left--) {
    const answer = await fetch(`${brain}/v1/runner/join`, { method: "POST", body, signal: AbortSignal.timeout(15_000) })
      .then(async (response) => ({ status: response.status, text: await response.text() })).catch(() => undefined);
    if (answer?.status === 201) {
      const { runner } = JSON.parse(answer.text) as { runner: string };
      const common = { brain, runner, name, kind };
      return { runner: { ...common, secret }, gateway: { ...common, secret: git } };
    }
    if (answer && answer.status < 500) {
      const known = Object.keys(WRONG).find((error) => answer.text.includes(`"${error}"`));
      throw new Error(known ? WRONG[known] : "Remy doesn't take computers like this one yet.");
    }
    if (left <= 1) throw new Error("Remy can't be reached. Check this computer's connection, then try again.");
    await sleep(1_000);
  }
}
