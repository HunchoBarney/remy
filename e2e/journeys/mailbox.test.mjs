import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => { rig = await startRig({ connected: ["gmail"] }); me = await person(rig) })
after(async () => { await me?.close(); await rig?.stop() })

/** What the Brain's own database holds for a mailbox, in the runtime Cloudflare runs, whose SQLite refuses things node's allows. */
const kept = (account) => {
  const key = createHash("sha256").update(account).digest("hex")
  const cloud = join(rig.dir, "cloud")
  return readdirSync(cloud, { recursive: true }).filter((path) => path.endsWith(".sqlite")).flatMap((path) => {
    const db = new DatabaseSync(join(cloud, path), { readOnly: true })
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'feed_cache'").get()) return []
      return db.prepare("SELECT key FROM feed_cache WHERE instr(key, ?) > 0").all(key).map((row) => row.key.replace(key, "mailbox"))
    } finally { db.close() }
  })
}

test("a mailbox that loses its connection leaves no copy of its mail behind", async () => {
  await me.go("Inbox")
  await me.sees("Contract redlines, need your OK", 20_000)
  await me.page.getByRole("button", { name: /^Dana Wu: Contract/ }).first().click()
  await me.sees(/a 60 day exit/)
  await me.page.keyboard.press("Escape")
  const { id } = rig.services.rows.find((row) => row.toolkit.slug === "gmail")
  assert.ok(kept(id).some((key) => key.includes(":detail:")), "the open email was kept")
  rig.services.rows.splice(rig.services.rows.findIndex((row) => row.id === id), 1)
  await me.reopen()
  await me.go("Inbox")
  await me.page.waitForTimeout(3_000)
  assert.deepEqual(kept(id), [])
})
