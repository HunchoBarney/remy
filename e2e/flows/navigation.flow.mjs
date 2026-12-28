import assert from "node:assert/strict"

export const name = "navigation"
export const description = "All 9 NextApp areas across light and dark themes, Home subviews, and command palette"

const AREAS = [
  { label: "Home", attr: "home" },
  { label: "Mail", attr: "mail" },
  { label: "Create", attr: "code" },
  { label: "Bots", attr: "bots" },
  { label: "Calendar", attr: "calendar" },
  { label: "People", attr: "contacts" },
  { label: "Notes", attr: "notes" },
  { label: "Devices", attr: "devices" },
  { label: "Settings", attr: "settings" },
]

export async function run({ createSession, checkState }) {
  const session = await createSession({
    connected: ["gmail", "googlecalendar"],
    width: 1280,
    height: 800,
    dark: false,
  })
  const { page } = session

  // Cold open: wait for real Home Calendar + Mail scan to settle
  await session.sees("Design review", 15_000)
  await session.sees("Re: Q4 deck", 15_000)
  await session.sees("Thanks Jordan. Let me check")
  await checkState(session, "light-home-today", { expectArea: "home" })

  // Home subviews: To-dos and What Remy did
  const homeNav = page.getByRole("navigation", { name: "Home" })
  await homeNav.getByRole("button", { name: /^To-dos/ }).click()
  await page.getByRole("button", { name: "New to-do" }).waitFor({ state: "visible" })
  await checkState(session, "light-home-todos", { expectArea: "home" })

  await homeNav.getByRole("button", { name: "What Remy did" }).click()
  await checkState(session, "light-home-activity", { expectArea: "home" })

  // Traverse all 9 areas in light mode
  for (const { label, attr } of AREAS) {
    await session.area(label)
    if (label === "Mail") {
      await session.sees("Dinner Saturday?", 15_000)
      await session.sees("Can you send me the corrected version")
    } else if (label === "Calendar") {
      await session.sees("Lunch with Jordan", 15_000)
      await session.sees("Vendor demo")
    } else if (label === "People") {
      const email = "events@acme.co"
      await page.getByRole("button", { name: "New contact" }).waitFor({ state: "visible" })
      const list = page.getByRole("listbox", { name: "Contacts" })
      const selected = list.getByRole("option", { name: /^events@acme\.co,/, selected: true })
      const top = () => list.evaluate(el => el.scrollTop)
      await selected.waitFor()
      const initialTop = await top()
      const details = page.getByRole("region", { name: "Contact details" })
      const coming = details.getByRole("region", { name: "Coming up" })
      await coming.waitFor()
      await session.waitForContactMail(email)
      await list.getByRole("option", { name: "sam@ortiz.dev, Standup", exact: true }).waitFor()
      await coming.getByRole("button", { name: /^Vendor demo\b/ }).filter({ hasText: "with Dana Wu" }).waitFor()
      assert.equal(await selected.count(), 1)
      assert.equal(await top(), initialTop)
      await details.getByRole("heading", { name: email, exact: true }).waitFor()
      await checkState(session, "light-contacts", { expectArea: attr })

      await details.getByRole("button", { name: "Add to contacts", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "New contact" })
      const address = dialog.getByRole("textbox", { name: "Email", exact: true })
      await address.waitFor()
      assert.equal(await address.inputValue(), email)
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      continue
    } else if (label === "Create" || label === "Bots") {
      await page.getByRole("main").getByRole("heading", { name: "Use your ChatGPT plan" }).waitFor()
      assert.equal(await page.getByRole("button", { name: "New bot" }).count(), 0)
    } else if (label === "Notes") await page.getByRole("tab", { name: "Notes" }).waitFor({ state: "visible" })
    await checkState(session, `light-${attr}`, { expectArea: attr })
  }

  // Command palette (Search) opens cleanly and closes on Escape
  await page.keyboard.press("Meta+k")
  const searchInput = page.getByPlaceholder("Search or ask Remy")
  await searchInput.waitFor({ state: "visible" })
  await checkState(session, "light-command-palette")
  await page.keyboard.press("Escape")
  await searchInput.waitFor({ state: "hidden" })

  // Switch to dark theme via Settings Appearance radio button and verify DOM dark class
  await session.area("Settings")
  const appearanceBtn = page.getByRole("button", { name: "Appearance" })
  if (await appearanceBtn.isVisible().catch(() => false)) {
    await appearanceBtn.click()
  }
  const darkRadio = page.getByRole("radio", { name: "Dark" })
  if (await darkRadio.isVisible().catch(() => false)) {
    await darkRadio.click()
  } else {
    await session.setTheme("dark")
  }
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"), null, { timeout: 5_000 })

  // Traverse all 9 areas in dark mode
  for (const { label, attr } of AREAS) {
    await session.area(label)
    const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"))
    assert.equal(isDark, true, `expected dark theme on ${label}`)
    await checkState(session, `dark-${attr}`, { expectArea: attr })
  }
}
