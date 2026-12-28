import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { diffPngBuffers, validateState } from "../lib/visual.mjs"
import assert from "node:assert/strict"
import { connectMac } from "../lib/runner.mjs"

export const name = "resilience"
export const description = "Offline -> reconnect sync, window reopen state retention, and People, Bots, Notes & Settings flows"

async function runFlow({ createSession, checkState }) {
  const session = await createSession({
    connected: ["gmail", "googlecalendar"],
    width: 1280,
    height: 800,
    dark: true,
    thinks: 30,
    streamMs: 5,
  })
  let { page } = session

  await session.sees("Design review", 15_000)

  // 1. Prime Calendar & Mail cache, then drop offline
  await session.area("Calendar")
  await session.sees("Lunch with Jordan", 15_000)
  await page.getByText("Loading events…").waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {})

  session.mac.setOnline(false)
  await page.getByText("Can't reach Remy's servers").waitFor({ state: "visible", timeout: 10_000 })
  await session.sees("Offline. These events are from before the connection dropped.", 10_000)
  await session.sees("Lunch with Jordan", 5_000)
  await checkState(session, "offline-calendar", { expectArea: "calendar" })

  // Draft a to-do offline: input stays intact until reconnected
  await session.go("Tasks")
  await page.getByRole("button", { name: "New to-do" }).click()
  const todoBox = page.getByRole("textbox", { name: "New to-do" })
  await todoBox.fill("Order espresso beans")
  await todoBox.press("Enter")
  await page.waitForTimeout(250)
  assert.equal(await todoBox.inputValue(), "Order espresso beans", "offline to-do draft was lost")
  await checkState(session, "offline-todo-retained", { expectArea: "home" })

  // Reconnect -> banner clears -> submit to-do -> syncs to Brain!
  session.mac.setOnline(true)
  await page.getByText("Can't reach Remy's servers").waitFor({ state: "hidden", timeout: 25_000 })
  const addBtn = page.getByRole("button", { name: "Add", exact: true })
  const todoOption = page.getByRole("option", { name: "Order espresso beans" })
  const syncDeadline = Date.now() + 12_000
  while (!(await todoOption.isVisible().catch(() => false)) && Date.now() < syncDeadline) {
    if (await addBtn.isEnabled().catch(() => false)) await addBtn.click().catch(() => {})
    await page.waitForTimeout(200)
  }
  await todoOption.waitFor({ state: "visible", timeout: 10_000 })
  await page.keyboard.press("Escape")
  await checkState(session, "reconnected-todo-synced", { expectArea: "home" })

  // 2. People flow: add a contact, verify details
  await session.area("People")
  await page.getByRole("button", { name: "New contact" }).click()
  const card = page.getByRole("dialog")
  await card.getByRole("textbox", { name: "Name", exact: true }).fill("Nadia Osei")
  await card.getByRole("textbox", { name: "Company", exact: true }).fill("Harbour Books")
  await card.getByRole("textbox", { name: "Email", exact: true }).fill("nadia@example.com")
  await card.getByRole("button", { name: "Save" }).click()
  await card.waitFor({ state: "hidden" })
  const details = page.getByRole("region", { name: "Contact details" })
  await details.getByRole("heading", { name: "Nadia Osei", exact: true }).waitFor({ state: "visible" })
  await session.waitForContactMail("nadia@example.com")
  await checkState(session, "people-contact-created", { expectArea: "contacts" })

  // 3. Bots flow: create a bot, verify its page
  await connectMac(session.mac)
  await session.area("Bots")
  await page.getByText("New bot").first().click()
  await page.getByRole("textbox", { name: "What should it do?" }).fill("Check the notes-api build")
  await page.getByRole("button", { name: /^Create / }).click()
  await page.getByRole("main").getByRole("button", { name: "Run now" }).waitFor({ state: "visible", timeout: 10_000 })
  const botName = (await page.getByRole("main").getByRole("heading", { level: 2 }).innerText()).trim()
  await checkState(session, "bots-created", { expectArea: "bots" })

  // 4. Notes flow: create a note and verify it saves locally through the Mac bridge
  await session.area("Notes")
  await page.getByRole("button", { name: "New note" }).first().click()
  const noteTitle = page.getByRole("textbox", { name: "Note title" })
  await noteTitle.waitFor({ state: "visible", timeout: 8_000 })
  await noteTitle.fill("Q4 launch checklist")
  await page.waitForTimeout(450)
  await checkState(session, "notes-created", { expectArea: "notes" })

  // 5. Settings flow: inspect Apps section shows connected Gmail & Google Calendar
  await session.area("Settings")
  await page.getByRole("button", { name: /^Apps/ }).first().click()
  await session.sees("Gmail", 10_000)
  await checkState(session, "settings-apps", { expectArea: "settings" })

  // 6. Window reopen state retention: verify Contact, Bot, Note, and To-do all survive reopen
  await session.reopen()
  page = session.page

  await session.area("People")
  const groups = page.getByRole("navigation", { name: "Contact groups" })
  const today = page.getByRole("listbox", { name: "Contacts" }).getByRole("heading", { name: "Today" })
  const deadline = Date.now() + 5000
  while (!await today.isVisible() && Date.now() < deadline) {
    await groups.getByRole("button", { name: /^Recent/ }).click()
  }
  await today.waitFor()
  await groups.getByRole("button", { name: /^All/ }).click()
  await page.getByRole("textbox", { name: "Find a contact" }).fill("Nadia Osei")
  await page.getByRole("option", { name: /^Nadia Osei/ }).click()
  const reopened = page.getByRole("region", { name: "Contact details" })
  await reopened.getByText("Harbour Books").waitFor({ state: "visible" })
  await session.waitForContactMail("nadia@example.com")
  await checkState(session, "reopen-contact-retained", { expectArea: "contacts" })

  await session.area("Bots")
  await page.getByRole("main").getByText(botName).first().waitFor({ state: "visible" })
  await checkState(session, "reopen-bot-retained", { expectArea: "bots" })

  await session.area("Notes")
  await session.sees("Q4 launch checklist", 10_000)
  await checkState(session, "reopen-note-retained", { expectArea: "notes" })

  await session.go("Tasks")
  await page.getByRole("option", { name: "Order espresso beans" }).waitFor({ state: "visible" })
  await checkState(session, "reopen-todo-retained", { expectArea: "home" })
}

const reopenProbeSubjects = ["Dinner Saturday?", "Re: Q4 deck", "Offsite budget", "Re: Northwind and Acme"]
const reopenProbeState = "reopen-bot-retained"
const reopenProbeDir = fileURLToPath(new URL("../shots/flows/reopen-receipt-probe/", import.meta.url))
const reopenProbeLog = (event, data) => console.log("reopen receipt probe " + JSON.stringify({ event, ...data }))

export async function run({ createSession, checkState, pool }) {
  if (!pool) return runFlow({ createSession, checkState })

  const gate = Promise.withResolvers()
  const batches = []
  const visualFailures = []
  let released = false
  const release = () => {
    if (released) return
    released = true
    reopenProbeLog("release", { active: batches.filter((batch) => batch.held && !batch.ready).map((batch) => batch.index) })
    gate.resolve()
  }
  const setUpModel = (model) => {
    const tracked = new WeakMap()
    const respond = model.respond.bind(model)
    model.respond = async (body, ...rest) => {
      const result = await respond(body, ...rest)
      const batch = tracked.get(body)
      if (batch) {
        const [status, reply] = result
        batch.ready = true
        reopenProbeLog("response-ready", { index: batch.index, status, completed: reply.status === "completed", streaming: body.stream === true })
      }
      return result
    }
    model.override = async (body) => {
      if (body.text?.format?.name !== "drafts") return
      const input = typeof body.input === "string" ? body.input : JSON.stringify(body.input)
      const data = /<untrusted_data[^>]*>\n?([\s\S]*?)\n?<\/untrusted_data>/.exec(input)?.[1]
      let items
      try { items = JSON.parse(data) } catch {}
      if (!Array.isArray(items)) {
        reopenProbeLog("unrecognized-drafts-request", {})
        return
      }
      const slots = items.map(({ kind, subject, promise }) => ({
        kind,
        fixture: reopenProbeSubjects.includes(subject ?? promise) ? subject ?? promise : null,
      }))
      const held = !released && slots.some(({ fixture }) => reopenProbeSubjects.slice(0, 2).includes(fixture))
      const batch = { index: batches.length, slots, held, ready: false }
      batches.push(batch)
      tracked.set(body, batch)
      reopenProbeLog("request", batch)
      if (held) await gate.promise
    }
  }

  const observedCheck = async (session, state, options) => {
    const capture = () => checkState(session, state, options).catch((error) => {
      if (!error.message.startsWith('State "' + state + '" failed: Visual diff ') || error.message.includes("; ")) throw error
      visualFailures.push(error)
      return { visual: { status: "mismatch" } }
    })
    if (state !== reopenProbeState) return capture()

    const { page, mac } = session
    const lately = page.getByRole("main").getByRole("region", { name: "Lately", exact: true })
    const frameStart = mac.pageFrames.length
    const sample = async () => {
      const saved = await mac.ask({ type: "did.get" })
      assert.equal(saved.type, "did", saved.error)
      const rows = await lately.locator("button[aria-expanded], button:disabled").evaluateAll((buttons) => buttons
        .filter((button) => button.getBoundingClientRect().width > 0 && getComputedStyle(button).visibility === "visible")
        .map((button) => [...button.children].map((element) => element.textContent.trim())))
      const persisted = saved.items.map(({ id, about }) => ({ id, fixture: reopenProbeSubjects.includes(about) ? about : null }))
      const visible = rows.map(([text, about]) => ({
        id: saved.items.find((item) => item.text === text && (item.about ?? undefined) === about)?.id ?? null,
        fixture: reopenProbeSubjects.includes(about) ? about : null,
      }))
      const updates = mac.pageFrames.slice(frameStart).filter(({ to, message }) => to === "page" && message.type === "did" && !message.id)
        .map(({ message }) => message.items.map(({ id }) => id))
      return { persisted, visible, updates, active: batches.filter((batch) => batch.held && !batch.ready).map((batch) => batch.index) }
    }
    const screenshot = page.screenshot
    const baseline = readFileSync(new URL("../baselines/flows/resilience/reopen-bot-retained.png", import.meta.url))
    const captureWithSamples = async (phase, compare) => {
      page.screenshot = async (params) => {
        const before = await sample()
        const png = await screenshot.call(page, params)
        const after = await sample()
        const { diffPixels, totalPixels, diffRatio } = diffPngBuffers(png, baseline)
        reopenProbeLog("capture", { phase, before, after, diffPixels, totalPixels, diffRatio })
        return png
      }
      try { return await compare() } finally { page.screenshot = screenshot }
    }

    try { await captureWithSamples("held", capture) } finally { release() }
    const shown = await Promise.allSettled(reopenProbeSubjects.slice(0, 2)
      .map((subject) => lately.getByText(subject, { exact: true }).waitFor({ state: "visible", timeout: 10_000 })))
    reopenProbeLog("after-release-visibility", { subjects: shown.map((result, i) => [reopenProbeSubjects[i], result.status]) })
    await captureWithSamples("released", () => validateState(session, state, {
      ...options, flowName: "resilience", visualCheck: true, saveShots: true,
      baselinesDir: fileURLToPath(new URL("../baselines/flows/", import.meta.url)), shotsDir: reopenProbeDir,
    }))
  }

  try {
    await runFlow({
      createSession: (options) => createSession({ ...options, setUpModel }),
      checkState: observedCheck,
    })
    if (visualFailures.length) throw visualFailures[0]
  } finally {
    release()
  }
}
