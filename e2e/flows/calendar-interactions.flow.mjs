import assert from "node:assert/strict"

export const name = "calendar-interactions"
export const description = "Switch calendar views with the menu, add a timed meeting with a place and inspect the saved event"

export async function run({ createSession, checkState }) {
  const session = await createSession({ calendarRole: "owner" })
  const { page, services } = session
  const grid = page.getByRole("region", { name: "Calendar grid" })
  const event = grid.locator(":scope > :not(aside)").getByRole("button", { name: /^Budget review,/ })
  const check = async (state) => {
    await grid.getByText("Loading events…").waitFor({ state: "hidden" })
    await checkState(session, state, { expectArea: "calendar" })
  }
  const switchView = async (from, to) => {
    await grid.getByRole("button", { name: from, exact: true }).click()
    await page.getByRole("menuitem", { name: new RegExp("^" + to) }).click()
    await grid.getByRole("button", { name: "Next " + to.toLowerCase(), exact: true }).waitFor()
  }

  await session.area("Calendar")
  await session.sees("Lunch with Jordan")
  await session.sees("Vendor demo")
  await page.getByText("3 h 45 min until Design review").waitFor()
  await check("week")
  await switchView("Week", "Day")
  await grid.getByRole("button", { name: /^Design review,/ }).waitFor()
  await check("day")

  await grid.getByRole("button", { name: "New event" }).click()
  const dialog = page.getByRole("dialog", { name: "New event" })
  await dialog.getByLabel("Event title and time").fill("Budget review today 1pm to 2pm at Pier 9")
  await dialog.getByText(/Budget review · .*1:00 PM – 2:00 PM/).waitFor()
  await check("range-and-place")
  await dialog.getByRole("button", { name: "Add event" }).click()
  await dialog.waitFor({ state: "detached" })
  const saved = [...services.google.rows.values()].filter(({ summary }) => summary === "Budget review")
  assert.equal(saved.length, 1)
  assert.equal(saved[0].location, "Pier 9")
  assert.equal(Date.parse(saved[0].end.dateTime) - Date.parse(saved[0].start.dateTime), 3_600_000)

  await event.click()
  const details = page.getByRole("dialog", { name: "Event details" })
  await details.getByText("Pier 9").waitFor()
  await check("event-details")
  await details.getByRole("button", { name: "Close" }).click()
  await switchView("Day", "Month")
  await event.waitFor()
  await check("month")
  await switchView("Month", "Week")
  await event.waitFor()
  await check("week-with-event")
}
