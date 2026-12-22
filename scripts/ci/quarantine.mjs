// Tests that sometimes fail for no fault of the change under test. A quarantined test still runs and is still
// reported, but can't fail its check. Each entry ends by itself after at most 14 days, and the test counts again.
import { readFileSync } from "node:fs"
import { checks } from "./checks.mjs"

const DAY = 24 * 60 * 60 * 1000

/** Throws on an entry that is missing something, isn't exact about which test, or asks for more than 14 days. */
export function active(entries, check, now = Date.now()) {
  for (const entry of entries) {
    for (const field of ["check", "test", "issue", "since", "until"]) if (!entry[field]) throw new Error(`scripts/ci/quarantine.json: ${entry.test ?? "an entry"} needs "${field}"`)
    const steps = checks[entry.check]?.steps.flat()
    if (!steps) throw new Error(`scripts/ci/quarantine.json: there is no check called ${entry.check}`)
    if (!entry.file && !steps.some((step) => step.swiftTests)) throw new Error(`scripts/ci/quarantine.json: ${entry.test} needs "file", because two files can have a test of that name`)
    for (const day of [entry.since, entry.until]) if (Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new Error(`scripts/ci/quarantine.json: ${day} isn't a date like 2026-12-21`)
    const days = (Date.parse(entry.until) - Date.parse(entry.since)) / DAY + 1
    if (!(days >= 1 && days <= 14)) throw new Error(`scripts/ci/quarantine.json: ${entry.test} can be quarantined for 14 days at most`)
  }
  return entries.filter((entry) => entry.check === check && now >= Date.parse(entry.since) && now < Date.parse(entry.until) + DAY)
}
export const quarantined = (check) => active(JSON.parse(readFileSync(new URL("quarantine.json", import.meta.url), "utf8")), check)
