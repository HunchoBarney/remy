// Writes one JSON line per finished test, for node-tests.mjs to add up.
import { inspect } from "node:util"

export default async function* report(events) {
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue
    const { name, nesting, todo, skip, details } = data
    yield JSON.stringify({ name, nesting, ok: type === "test:pass", todo, skip, ms: details.duration_ms, ...(type === "test:fail" ? { error: inspect(details.error?.cause ?? details.error) } : {}) }) + "\n"
  }
}
