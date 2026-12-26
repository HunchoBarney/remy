import assert from "node:assert/strict"

export const name = "local-first-reload"
export const description = "Reload a saved to-do from IndexedDB without the Brain, then sync from the cached revision"

async function until(page, description, read) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await page.waitForTimeout(50)
  }
  assert.fail(description)
}

export async function run({ createSession, checkState }) {
  const session = await createSession()
  const { mac, page } = session
  const title = "Return the library books"
  const todo = page.getByRole("option", { name: title })
  const offline = page.getByText("Can't reach Remy's servers")

  await session.sees("Design review")
  await session.go("Tasks")
  await page.getByRole("button", { name: "New to-do" }).click()
  const input = page.getByRole("textbox", { name: "New to-do" })
  await input.fill(title)
  await input.press("Enter")
  await todo.waitFor()
  await input.press("Escape")
  const key = await page.evaluate(() => window.remyHomeKey)
  const home = new URL(page.url()).origin
  const cached = await until(page, "to-do never committed to this home's IndexedDB snapshot", async () => {
    const { origins } = await session.context.storageState({ indexedDB: true })
    const db = origins.find(({ origin }) => origin === home)?.indexedDB.find(({ name }) => name === "remy.work.cache")
    const row = db?.stores.find(({ name }) => name === "homes")?.records.find((record) => record.key === key)?.value
    return row?.entries.some(({ kind, object }) => kind === "issue" && object?.title === title) && row.lastRevision
  })
  await checkState(session, "todo-persisted", { expectArea: "home" })

  mac.setOnline(false)
  await offline.waitFor()
  const from = mac.pageFrames.length
  await page.reload()
  await session.go("Tasks")
  await todo.waitFor({ timeout: 2000 })
  assert.equal(mac.connected, false)
  await checkState(session, "offline-reload", { expectArea: "home" })

  mac.setOnline(true)
  const frames = () => mac.pageFrames.slice(from)
  const sync = await until(page, "no incremental sync after reconnect", () =>
    frames().find(({ to, message }) => to === "mac" && message.type === "core.get" && message.query.op === "sync")?.message)
  assert.equal(sync.query.revision, cached)
  const reply = await until(page, "Brain did not answer sync", () =>
    frames().find(({ to, message }) => to === "page" && message.id === sync.id)?.message)
  assert.equal(reply.type, "core")
  assert.ok(!reply.reset)
  await offline.waitFor({ state: "hidden" })
  await todo.waitFor()
  assert.ok(!frames().some(({ message }) => message.query?.op === "open"), "unexpected full reopen")
  await checkState(session, "synced-from-cache", { expectArea: "home" })
}
