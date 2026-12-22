// Gets the sandbox ready before it runs, in a container of its own (`setup` in sandbox/compose.yaml) that no run ever
// sees. It alone may write the secrets, which are in Docker volumes: files shared from Windows would be open to every user.
//   prepare                    the key between the runner and the gateway, and a place for Codex's sign-in
//   join <brain> <name> <code> [kind]  trades a code from Remy for a sign-in
//   known                      succeeds when there is a sign-in that Remy hasn't taken back
//   forget                     deletes the sign-ins
import { randomBytes } from "node:crypto";
import { chownSync, existsSync, rmSync } from "node:fs";
import { ownHome } from "./codex.ts";
import { replace } from "./journal.ts";
import { join, knows, readSignIn, type SignIn } from "./sign-in.ts";

const GATEWAY = 10_003;
const CODEX = 10_002;

const keep = (who: "runner" | "gateway", name: string, secret: string) => {
  const file = `/secrets/${who}/${name}`;
  replace(file, secret);
  if (who === "gateway") chownSync(file, GATEWAY, GATEWAY);
};

const [step, brain, name, code, kind = "pc"] = process.argv.slice(2);
const SIGN_INS = ["/secrets/runner/sign-in.json", "/secrets/gateway/sign-in.json"];
if (step === "prepare") {
  if (!existsSync("/secrets/runner/key") || !existsSync("/secrets/gateway/key")) {
    const key = randomBytes(32).toString("base64url");
    for (const who of ["runner", "gateway"] as const) keep(who, "key", key);
  }
  ownHome("/data/codex", { uid: CODEX, gid: CODEX });
} else if (step === "join") {
  try {
    const { runner, gateway } = await join(brain!.replace(/\/+$/, ""), code!.trim(), name!, kind as SignIn["kind"]);
    keep("gateway", "sign-in.json", JSON.stringify(gateway));
    keep("runner", "sign-in.json", JSON.stringify(runner));
  } catch (error) {
    console.log((error as Error).message);
    process.exitCode = 1;
  }
} else if (step === "known") {
  process.exitCode = SIGN_INS.every((file) => existsSync(file)) && (await knows(readSignIn(SIGN_INS[0]!))) !== 401 ? 0 : 1;
} else if (step === "forget") {
  for (const file of SIGN_INS) rmSync(file, { force: true });
} else {
  console.error("prepare, join <brain> <name> <code> [kind], known or forget");
  process.exitCode = 2;
}
