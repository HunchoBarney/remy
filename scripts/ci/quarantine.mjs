// Tests that sometimes fail for no fault of the change under test. A quarantined test still runs and is still
// reported, but can't fail its check. Each entry ends by itself after at most 14 days, and the test counts again.
import { readFileSync } from "node:fs"

const DAY = 24 * 60 * 60 * 1000

/** Throws on an entry that is missing something or asks for more than 14 days. */
export function active(entries, check, now = Date.now()) {
  for (const entry of entries) {
    for (const field of ["check", "test", "issue", "since", "until"]) if (!entry[field]) throw new Error(`scripts/ci/quarantine.json: ${entry.test ?? "an entry"} needs "${field}"`)
    if (!(Date.parse(entry.until) - Date.parse(entry.since) <= 14 * DAY)) throw new Error(`scripts/ci/quarantine.json: ${entry.test} can be quarantined for 14 days at most`)
  }
  return entries.filter((entry) => entry.check === check && now < Date.parse(entry.until) + DAY)
}
export const quarantined = (check) => active(JSON.parse(readFileSync(new URL("quarantine.json", import.meta.url), "utf8")), check)
