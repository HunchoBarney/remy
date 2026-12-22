// The sandbox's only way out (sandbox/compose.yaml), in a container of its own. REMY_GATEWAY holds its settings.
import { readFileSync } from "node:fs";
import { Gateway, type Grant } from "./gateway.ts";

const { git, allow, broker, model } = JSON.parse(process.env.REMY_GATEWAY!);
const secret = (name: string) => readFileSync(process.env[name]!, "utf8").trim();

async function ask(what: object): Promise<Response | undefined> {
  const answer = await fetch(broker, { method: "POST", headers: { authorization: `Bearer ${secret("REMY_BROKER_SECRET_FILE")}` }, body: JSON.stringify(what), signal: AbortSignal.timeout(15_000) });
  if (answer.status === 404) return undefined;
  if (!answer.ok) throw new Error(`The broker answered ${answer.status}.`);
  return answer;
}

async function modelKey(): Promise<string> {
  const answer = await ask({ model: true });
  if (!answer) throw new Error("The broker has no model key.");
  return answer.text();
}

new Gateway({
  git, allow, key: secret("REMY_GATEWAY_KEY_FILE"),
  grant: async (runId) => (await ask({ grant: runId }))?.json() as Promise<Grant | undefined>,
  ...(model && { model: { url: model, key: modelKey } }),
  log: (entry) => console.log(JSON.stringify(entry)),
}).server.listen(8080, "0.0.0.0");
process.once("SIGTERM", () => process.exit(0));
