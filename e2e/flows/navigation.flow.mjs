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
      await page.getByRole("button", { name: "New contact" }).waitFor({ state: "visible" })
      const details = page.getByRole("region", { name: "Contact details" })
      await details.getByRole("region", { name: "Coming up" }).waitFor()
      await session.waitForContactMail("events@acme.co")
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
