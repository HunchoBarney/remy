import assert from "node:assert/strict"

export const name = "mail-and-calendar"
export const description = "Mail inbox/threads/drafting/replying, Calendar day/week/month/year navigation, quick-add event, and reload persistence"

export async function run({ createSession, checkState }) {
  const session = await createSession({
    connected: ["gmail", "googlecalendar"],
    calendarRole: "owner",
    width: 1280,
    height: 800,
    dark: false,
  })
  const { page } = session

  // 1. Open Mail and inspect real Inbox threads
  await session.sees("Thanks Jordan. Let me check")
  await session.area("Mail")
  const list = page.getByRole("region", { name: "Conversations" })
  const dinnerRow = list.getByRole("button", { name: /Dinner Saturday\?/ }).first()
  await dinnerRow.waitFor({ state: "visible", timeout: 15_000 })
  await list.getByRole("button", { name: /Re: Q4 deck/ }).click()
  await session.sees("Can you send me the corrected version")
  await checkState(session, "mail-inbox", { expectArea: "mail" })

  // Open thread and verify message content
  await dinnerRow.click()
  await session.sees(/They need a number by tonight/, 10_000)
  await checkState(session, "mail-thread-open", { expectArea: "mail" })

  // Draft and edit a reply, verify layout, then send
  await page.getByRole("button", { name: "Reply", exact: true }).first().click()
  const msgBox = page.getByRole("textbox", { name: "Message" })
  await msgBox.waitFor({ state: "visible" })
  await msgBox.fill("Count me in for Saturday.")
  assert.equal(await msgBox.inputValue(), "Count me in for Saturday.")
  // Edit draft text before sending
  await msgBox.fill("Yes, count both of us in for Saturday at 7!")
  assert.equal(await msgBox.inputValue(), "Yes, count both of us in for Saturday at 7!")
  const reply = page.getByRole("group", { name: "Reply", exact: true })
  await reply.getByText("Draft saved", { exact: true }).waitFor()
  const review = reply.getByRole("region", { name: "Gmail reply review" })
  await review.getByText("From sam@riverastudio.dev · To jordan.lee@gmail.com", { exact: true }).waitFor()
  await review.getByText(/They need a number by tonight/).waitFor()
  assert.equal(await msgBox.inputValue(), "Yes, count both of us in for Saturday at 7!")
  assert.ok(await reply.getByRole("button", { name: /^Send/ }).isEnabled())
  assert.equal(session.services.outbox.length, 0)
  await checkState(session, "mail-reply-draft", { expectArea: "mail" })

  await page.getByRole("button", { name: /^Send/ }).first().click()
  // Wait for outbox delivery (Mail holds briefly for undo or sends right away; click Send now if held)
  const sendNow = page.getByRole("button", { name: "Send now" })
  if (await sendNow.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await sendNow.click()
  }
  const mailDeadline = Date.now() + 12_000
  while (!session.services.outbox.some((m) => m.body.includes("count both of us in")) && Date.now() < mailDeadline) {
    await page.waitForTimeout(50)
  }
  assert.ok(
    session.services.outbox.some((m) => m.body.includes("count both of us in")),
    "Mail reply never reached outbox"
  )
  const sent = page.locator("[data-sonner-toast]").getByText("Sent", { exact: true })
  await sent.waitFor()
  const text = "Yes, count both of us in for Saturday at 7!"
  const thread = page.getByRole("region", { name: "Dinner Saturday?", exact: true })
  const message = thread.getByRole("article", { name: /^Me,/ }).getByText(text, { exact: true })
  await message.waitFor()
  await page.getByRole("button", { name: "Reply", exact: true }).waitFor()
  await sent.waitFor({ state: "detached" })
  await thread.getByRole("button", { name: `Draft ${text}`, exact: true }).waitFor({ state: "detached" })
  assert.ok(await message.isVisible())
  assert.equal(session.services.outbox.length, 1)
  assert.equal(session.services.outbox[0].body, text)
  const deliveries = session.services.calls.filter(({ tool }) => ["GMAIL_REPLY_TO_THREAD", "GMAIL_SEND_EMAIL", "GMAIL_SEND_DRAFT", "GMAIL_FORWARD_MESSAGE"].includes(tool))
  assert.deepEqual(deliveries.map(({ tool }) => tool), ["GMAIL_REPLY_TO_THREAD"])
  await checkState(session, "mail-reply-sent", { expectArea: "mail" })

  // 2. Open Calendar and navigate across Week -> Day -> Month -> Year -> Week
  await session.area("Calendar")
  const calGrid = page.getByRole("region", { name: "Calendar grid" })
  await calGrid.waitFor({ state: "visible" })
  await session.sees("Lunch with Jordan", 15_000)
  await session.sees("Vendor demo")
  await checkState(session, "calendar-week", { expectArea: "calendar" })

  await calGrid.focus()
  await page.keyboard.press("d")
  await page.getByRole("button", { name: /^Next day$/i }).first().waitFor({ state: "visible", timeout: 6_000 })
  await checkState(session, "calendar-day", { expectArea: "calendar" })

  await calGrid.focus()
  await page.keyboard.press("m")
  await page.getByRole("button", { name: /^Next month$/i }).first().waitFor({ state: "visible", timeout: 6_000 })
  await calGrid.getByText("Loading events…").waitFor({ state: "hidden" })
  await checkState(session, "calendar-month", { expectArea: "calendar" })

  await calGrid.focus()
  await page.keyboard.press("y")
  const year = new Date().getFullYear()
  await page.getByRole("grid", { name: "July " + year }).waitFor({ state: "visible", timeout: 10_000 })
  await calGrid.getByText("Loading events…").waitFor({ state: "hidden" })
  await checkState(session, "calendar-year", { expectArea: "calendar" })

  await calGrid.focus()
  await page.keyboard.press("w")
  await page.getByRole("button", { name: /^Next week$/i }).first().waitFor({ state: "visible", timeout: 6_000 })

  // 3. Quick-add a new event via New event dialog
  await page.getByRole("button", { name: "New event" }).first().click()
  const dialog = page.getByRole("dialog", { name: "New event" })
  await dialog.waitFor({ state: "visible" })
  const titleInput = dialog.getByRole("textbox", { name: "Event title and time" })
  await titleInput.fill("Dentist checkup today at 1pm")
  await checkState(session, "calendar-quick-add-dialog", { expectArea: "calendar" })

  await dialog.getByRole("button", { name: "Add event" }).click()
  await dialog.waitFor({ state: "hidden", timeout: 10_000 })
  const inGrid = (name) => session.page.locator("[data-remy-calendar] > :not(aside)").getByRole("button", { name })
  const addedBtn = inGrid(/Dentist checkup,/)
  await addedBtn.waitFor({ state: "visible", timeout: 10_000 })
  await checkState(session, "calendar-event-added", { expectArea: "calendar" })

  // 4. Edit the event title via Event details -> Edit event dialog and verify persistence across reload
  await addedBtn.click()
  const detailPopover = page.getByRole("dialog", { name: "Event details" }).or(page.locator('[aria-label="Event details"]')).first()
  await detailPopover.waitFor({ state: "visible", timeout: 8_000 })
  await detailPopover.getByRole("button", { name: "Edit", exact: true }).click()
  const editDialog = page.getByRole("dialog", { name: "Edit event" })
  await editDialog.waitFor({ state: "visible", timeout: 8_000 })
  await editDialog.getByLabel("Title").fill("Dentist cleaning")
  await editDialog.getByRole("button", { name: "Save" }).click()
  await editDialog.waitFor({ state: "detached", timeout: 10_000 })
  await inGrid(/Dentist cleaning,/).waitFor({ state: "visible", timeout: 10_000 })
  await checkState(session, "calendar-event-edited", { expectArea: "calendar" })

  // 5. Reload window and verify edited Calendar event persists from the real Brain/Services state
  await session.reopen()
  await session.area("Calendar")
  await inGrid(/Dentist cleaning,/).waitFor({ state: "visible", timeout: 15_000 })
  await session.sees("Vendor demo")
  await checkState(session, "calendar-after-reload", { expectArea: "calendar" })
}
