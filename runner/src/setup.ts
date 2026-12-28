// Gets the sandbox ready before it runs, in a container of its own (`setup` in sandbox/compose.yaml) that no run ever
// sees. It alone may write the secrets, which are in Docker volumes: files shared from Windows would be open to every user.
//   prepare                    the key between the runner and the gateway, and a place for Codex's sign-in
//   join <brain> <name> <code> [kind]  trades a code from Remy for a sign-in
//   known                      succeeds when there is a sign-in that Remy hasn't taken back
//   forget                     deletes the sign-ins
import { chownSync, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { ownHome } from "./codex.ts";
import { replace } from "./journal.ts";
import { noProofs, retireProofs } from "./retire-proofs.ts";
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

function intactPC(runner: SignIn, gateway: SignIn): boolean {
  return gateway.kind === "pc" && gateway.brain === runner.brain && gateway.name === runner.name &&
    typeof runner.brain === "string" && !!runner.brain && typeof runner.name === "string" && !!runner.name &&
    typeof runner.runner === "string" && /^rnr_[0-9a-f]{32}$/.test(runner.runner) && runner.secret !== gateway.secret &&
    [runner, gateway].every(({ secret }) => typeof secret === "string" && /^[A-Za-z0-9_-]{43}$/.test(secret));
}

const [step, brain, name, code, kind = "pc"] = process.argv.slice(2);
const SIGN_INS = ["/secrets/runner/sign-in.json", "/secrets/gateway/sign-in.json"];
if (step === "prepare") {
  if (!existsSync("/secrets/runner/key") || !existsSync("/secrets/gateway/key")) {
    const key = newSecret();
    for (const who of ["runner", "gateway"] as const) keep(who, "key", key);
  }
  ownHome("/data/codex", { uid: CODEX, gid: CODEX });
} else if (step === "join" && kind === "pc" && !noProofs("/data/runner")) {
  process.exitCode = 2;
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
} else if (step === "known" || step === "retire") {
  try {
    const [runner, gateway] = SIGN_INS.map((file) => existsSync(file) ? readSignIn(file) : undefined);
    if (!runner || !gateway || runner.runner !== gateway.runner) {
      if (step === "retire") process.exitCode = 2;
      else if (noProofs("/data/runner")) process.exitCode = 1;
      else process.exitCode = !runner && !gateway ? 4 : 2;
    } else if (runner.kind === "pc" && !intactPC(runner, gateway)) {
      process.exitCode = 2;
    } else {
      const answer = await knows(runner);
      if (step === "retire") {
        if (runner.kind !== "pc" || answer !== 401 || !retireProofs("/data/runner")) process.exitCode = 2;
      } else if (answer === 401) process.exitCode = runner.kind === "pc" ? 3 : 1;
      else if (answer === 426) forget("joining");
      else if (runner.kind === "pc") process.exitCode = 2;
    }
  } catch { process.exitCode = 2; }
} else if (step === "forget") {
  let complete = false;
  try {
    const signedOut = SIGN_INS.every((file) => !lstatSync(file, { throwIfNoEntry: false }));
    const kind = signedOut ? "pc" : readSignIn(SIGN_INS[0]!).kind;
    complete = kind === "cloud" || (kind === "pc" && retireProofs("/data/runner"));
  } catch { complete = false; }
  forget("sign-in.json", "joining");
  if (!complete) process.exitCode = 4;
} else {
  console.error("prepare, join <brain> <name> <code> [kind], known, retire or forget");
  process.exitCode = 2;
}
