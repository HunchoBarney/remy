import assert from "node:assert/strict"

export const name = "devices-and-settings"
export const description = "Manage TV control across Settings and Devices, open iPhone pairing, and connect the owner's WHOOP"

export async function run({ createSession, checkState }) {
  const session = await createSession({ owner: true, tv: { on: false } })
  const { page } = session
  const settings = page.getByRole("navigation", { name: "Settings sections" })
  const button = (name) => page.getByRole("button", { name, exact: true })
  const control = page.getByRole("switch", { name: "Control my TV" })

  await session.area("Settings")
  await settings.getByRole("button", { name: "Devices" }).click()
  await session.sees("Just this Mac")
  assert.equal(await control.isChecked(), false)
  await control.click()
  await page.locator('[aria-label="Control my TV"][aria-checked=true]').waitFor()
  await checkState(session, "settings-tv-enabled", { expectArea: "settings" })

  await button("Add a Device").click()
  await page.getByRole("navigation", { name: "Your devices" }).getByRole("button", { name: /^TV/ }).click()
  await button("Set up…").waitFor()
  await checkState(session, "tv-setup", { expectArea: "devices" })
  await button("Turn off TV control").click()
  await button("Turn on TV control").waitFor()

  await button("Add a device").click()
  await page.getByRole("button", { name: /^A phone, Mac or PC with Remy/ }).click()
  const qr = page.getByLabel("Code for your iPhone")
  const code = page.getByText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/)
  await qr.waitFor()
  await code.waitFor()
  await session.sees("Good for 10 minutes.")
  await checkState(session, "iphone-pairing", { expectArea: "devices", mask: [qr, code] })
  await button("Done").click()
  await button("Turn on TV control").waitFor()

  await session.area("Settings")
  await settings.getByRole("button", { name: "Devices" }).click()
  assert.equal(await control.isChecked(), false)
  await settings.getByRole("button", { name: "Apps" }).click()
  await session.sees("WHOOP")
  await button("Connect").click()
  await session.sees("Continue in your browser")
  await checkState(session, "whoop-connecting", { expectArea: "settings" })

  assert.match(await session.allowWhoop(), /WHOOP is connected\./)
  await button("Disconnect").waitFor()
  await session.area("Home")
  await session.sees("Thanks Priya. I'll get back")
  await session.sees("Thanks Jordan. Let me check")
  await session.sees(/7h 21m asleep · 67% recovery/)
  await checkState(session, "home-whoop", { expectArea: "home" })
}
