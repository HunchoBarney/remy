// The sandbox's only way out (sandbox/compose.yaml), in a container of its own. REMY_GATEWAY holds its settings, and what
// it signs in with is files that only it can read, read again each time so they can be replaced.
import { existsSync, readFileSync } from "node:fs";
import { Gateway, type Grant } from "./gateway.ts";
import { bearer, readSignIn } from "./sign-in.ts";

/** Codex's sign-in and model, and where projects get their packages. */
const LISTED = ["chatgpt.com", "auth.openai.com", "api.openai.com", "github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
  "registry.npmjs.org", "registry.yarnpkg.com", "nodejs.org", "pypi.org", "files.pythonhosted.org", "index.crates.io", "static.crates.io", "proxy.golang.org", "sum.golang.org",
  "rubygems.org", "repo.maven.apache.org"].map((host) => ({ host, port: 443 }));

const { git = "https://github.com", allow = LISTED, model } = JSON.parse(process.env.REMY_GATEWAY || "{}");
const SIGN_IN = "/secrets/sign-in.json";
const secret = (name: string) => readFileSync(`/secrets/${name}`, "utf8").trim();

/** Where Remy is, once this computer joined. */
function brain() {
  if (!existsSync(SIGN_IN)) return [];
  const { protocol, hostname, port } = new URL(readSignIn(SIGN_IN).brain);
  return [{ host: hostname, port: Number(port) || (protocol === "https:" ? 443 : 80), private: protocol === "http:" }];
}

/** Asks the Brain, which knows what each run may do. */
async function grant(run: string, refused: boolean): Promise<Grant | string> {
  const signIn = readSignIn(SIGN_IN);
  const answer = await fetch(`${signIn.brain}/v1/runner/git`, {
    method: "POST", headers: { authorization: bearer(signIn) }, body: JSON.stringify({ run, ...(refused && { refused }) }), signal: AbortSignal.timeout(15_000),
  });
  if (answer.ok) return await answer.json() as Grant;
  const { detail } = await answer.json().catch(() => ({})) as { detail?: string };
  if (answer.status === 401) return "This computer was removed in Remy.";
  if (answer.status === 403 || answer.status === 404) return detail ?? "Remy said no.";
  throw new Error(`The Brain answered ${answer.status}. ${detail ?? ""}`);
}

new Gateway({
  git, grant, key: secret("key"),
  ...(model && { model: { url: model, key: async () => secret("model") } }),
  get allow() { return [...allow, ...brain()]; },
  log: (entry) => console.log(JSON.stringify(entry)),
}).server.listen(8080, "0.0.0.0");
process.once("SIGTERM", () => process.exit(0));
