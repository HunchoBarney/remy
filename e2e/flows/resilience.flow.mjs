import assert from "node:assert/strict"
import { connectMac } from "../lib/runner.mjs"

export const name = "resilience"
export const description = "Offline -> reconnect sync, window reopen state retention, and People, Bots, Notes & Settings flows"

export async function run({ createSession, checkState }) {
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
  const didReopen = session.mac.pageFrames.length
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
  const captureStart = session.mac.pageFrames.length
  try {
    await checkState(session, "reopen-bot-retained", { expectArea: "bots" })
  } finally {
    if (process.env.CI) {
      const frames = session.mac.pageFrames
      const captureEnd = frames.length
      const lastDid = frames.slice(0, didReopen).findLast(({ to, message }) => to === "page" && message.type === "did" && message.id)?.message
      const receipts = (items) => items?.map(({ id, at, text, about }) => ({ id, at, text, about }))
      const arrivals = frames.slice(didReopen, captureEnd).flatMap(({ at, to, message }, index) => {
        const phase = index + didReopen < captureStart ? "before check" : "during check"
        if (to === "mac" && message.type === "did.get") return [{ phase, at, request: message.id }]
        if (to === "page" && message.type === "did") return [{ phase, at, reply: message.id, items: receipts(message.items), gone: message.gone }]
        if (to === "page" && message.type === "activity" && /^(mac-|notice:|joined:|screen-pair:|remote:)/.test(message.item?.id)) {
          return [{ phase, at, activity: receipts([message.item]) }]
        }
        return []
      })
      const rows = await page.getByRole("region", { name: "Lately", exact: true })
        .locator("button[aria-expanded], button:disabled").evaluateAll((buttons) =>
          buttons.map((row) => Array.from(row.children, (span) => span.textContent.trim()))).catch(() => null)
      console.log("[bots reopen receipts]", JSON.stringify({ lastDid: receipts(lastDid?.items), arrivals, rows }))
    }
  }

  await session.area("Notes")
  await session.sees("Q4 launch checklist", 10_000)
  await checkState(session, "reopen-note-retained", { expectArea: "notes" })

  await session.go("Tasks")
  await page.getByRole("option", { name: "Order espresso beans" }).waitFor({ state: "visible" })
  await checkState(session, "reopen-todo-retained", { expectArea: "home" })
}
