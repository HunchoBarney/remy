// Gets the sandbox ready before it runs, in a container of its own (`setup` in sandbox/compose.yaml) that no run ever
// sees. It alone may write the secrets, which are in Docker volumes: files shared from Windows would be open to every user.
//   prepare                    the key between the runner and the gateway, and a place for Codex's sign-in
//   join <brain> <name> <code> [kind]  trades a code from Remy for a sign-in
//   known                      succeeds when there is a sign-in that Remy hasn't taken back
//   forget                     deletes the sign-ins
import { chownSync, existsSync, readFileSync, rmSync } from "node:fs";
import { ownHome } from "./codex.ts";
import { replace } from "./journal.ts";
import { retireProofs } from "./retire-proofs.ts";
import { join, knows, newSecret, readSignIn, type SignIn } from "./sign-in.ts";

const GATEWAY = 10_003;
const CODEX = 10_002;

const keep = (who: "runner" | "gateway", name: string, secret: string) => {
  const file = `/secrets/${who}/${name}`;
  replace(file, secret);
  if (who === "gateway") chownSync(file, GATEWAY, GATEWAY);
};

/** A secret for a sign-in to be, kept until the computer has joined: stopped halfway, it goes on with the same one, and the code he typed still works. */
const secretFor = (who: "runner" | "gateway") => {
  const file = `/secrets/${who}/joining`;
  if (!existsSync(file)) keep(who, "joining", newSecret());
  return readFileSync(file, "utf8");
};
const forget = (...names: string[]) => { for (const who of ["runner", "gateway"]) for (const name of names) for (const file of [name, `${name}.next`]) rmSync(`/secrets/${who}/${file}`, { force: true }); };

const [step, brain, name, code, kind = "pc"] = process.argv.slice(2);
const SIGN_INS = ["/secrets/runner/sign-in.json", "/secrets/gateway/sign-in.json"];
if (step === "prepare") {
  if (!existsSync("/secrets/runner/key") || !existsSync("/secrets/gateway/key")) {
    const key = newSecret();
    for (const who of ["runner", "gateway"] as const) keep(who, "key", key);
  }
  ownHome("/data/codex", { uid: CODEX, gid: CODEX });
} else if (step === "join") {
  try {
    const { runner, gateway } = await join(brain!.replace(/\/+$/, ""), code!.trim(), name!, kind as SignIn["kind"], undefined, { runner: secretFor("runner"), gateway: secretFor("gateway") });
    keep("gateway", "sign-in.json", JSON.stringify(gateway));
    keep("runner", "sign-in.json", JSON.stringify(runner));
    forget("joining");
  } catch (error) {
    console.log((error as Error).message);
    process.exitCode = 1;
  }
} else if (step === "known") {
  // Two of different joins are what a join that was cut short leaves.
  const whole = SIGN_INS.every((file) => existsSync(file)) && new Set(SIGN_INS.map((file) => readSignIn(file).runner)).size === 1;
  const answer = whole ? await knows(readSignIn(SIGN_INS[0]!)) : 401;
  if (answer === 401) process.exitCode = 1;
  // Only a sure answer: if the Brain is away, these may be all that is left of a code that was used.
  if (answer === 426) forget("joining");
} else if (step === "forget") {
  try {
    if (readSignIn(SIGN_INS[0]!).kind === "pc" && !retireProofs("/data/runner")) console.warn("Some local task file records couldn't be cleared.");
  } catch { console.warn("Local task file cleanup couldn't be confirmed."); }
  forget("sign-in.json", "joining");
} else {
  console.error("prepare, join <brain> <name> <code> [kind], known or forget");
  process.exitCode = 2;
}
