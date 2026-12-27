import assert from "node:assert/strict"

export const name = "create-and-chat"
export const description = "Threads, sending/queueing/stopping runs, chat rename, approval cards, and Create views"

export async function run({ createSession, checkState }) {
  const session = await createSession({
    connected: ["gmail", "googlecalendar"],
    width: 1280,
    height: 800,
    dark: false,
    thinks: 35,
    streamMs: 5,
  })
  const { page } = session
  const main = page.getByRole("main")

  await session.sees("Design review", 15_000)

  // 1. Start a thread and send a real message answered with Calendar tool
  const answer = await session.ask("What's on my calendar tomorrow?")
  assert.ok(!answer.refused, "Calendar ask refused: " + answer.text)
  await main.getByRole("log", { name: "Conversation" }).waitFor({ state: "visible" })
  await checkState(session, "thread-answered", { expectArea: "home" })

  // 2. Rename chat via Chat options menu
  await page.getByRole("button", { name: "Chat options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const nameBox = page.getByRole("textbox", { name: "Name" })
  await nameBox.fill("Tomorrow schedule check")
  await page.keyboard.press("Enter")
  await main.getByRole("heading", { name: "Tomorrow schedule check", exact: true }).waitFor({ state: "visible" })
  await checkState(session, "thread-renamed", { expectArea: "home" })

  // 3. Running state, typing/queueing while running, and stopping a run
  session.model.thinks = 3000
  const replyBox = main.getByRole("textbox", { name: "Reply" })
  await replyBox.fill("Plan my tomorrow")
  await page.keyboard.press("Enter")

  // Verify Remy enters active Working state with Stop button visible
  const stopBtn = main.getByRole("button", { name: "Stop" })
  await stopBtn.waitFor({ state: "visible", timeout: 8_000 })
  await checkState(session, "thread-running", { expectArea: "home" })

  // Type a follow-up draft while running (composer stays reachable & preserves edits), edit it, then clear & stop
  await replyBox.fill("Actually focus on afternoon")
  assert.equal(await replyBox.inputValue(), "Actually focus on afternoon")
  await replyBox.fill("Focus on afternoon meetings only")
  assert.equal(await replyBox.inputValue(), "Focus on afternoon meetings only")
  await checkState(session, "thread-draft-while-running", { expectArea: "home" })

  // Clear draft so primary Stop button is active and stop the running turn cleanly
  await replyBox.fill("")
  await stopBtn.click()
  await stopBtn.waitFor({ state: "hidden", timeout: 10_000 })
  session.model.thinks = 35
  await checkState(session, "thread-stopped", { expectArea: "home" })

  // 4. Approval card flow: script a GMAIL_SEND_EMAIL approval request, verify layout, approve, check outbox
  const sendCall = (to, body) => ({
    tool: "apps",
    args: { action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: to, subject: "Friday dinner", body } },
    id: "call_flow_" + "0".repeat(36),
  })
  session.model.override = (body) => {
    const input = JSON.stringify(body.input)
    if (!input.includes("Email Priya about Friday") || body.text?.format) return
    if (/it's done/.test(input)) return "Sent the note to Priya."
    if (input.includes("He has been asked")) return "Ready to send whenever you approve."
    return [sendCall("priya.shah@acme.co", "Friday at 7 works great for me.")]
  }

  await session.go("Chat")
  await session.ask("Email Priya about Friday")
  const approvalCard = main.getByRole("article", { name: /^Send an email to priya/i })
  await approvalCard.waitFor({ state: "visible", timeout: 10_000 })
  await approvalCard.getByText("Friday at 7 works great for me.").waitFor({ state: "visible" })
  await checkState(session, "approval-card-pending", { expectArea: "home" })

  await approvalCard.getByRole("button", { name: "Send", exact: true }).click()
  await approvalCard.waitFor({ state: "detached", timeout: 10_000 })
  const deadline = Date.now() + 8_000
  while (!session.services.outbox.some((m) => m.to === "priya.shah@acme.co") && Date.now() < deadline) {
    await page.waitForTimeout(30)
  }
  assert.ok(
    session.services.outbox.some((m) => m.to === "priya.shah@acme.co" && m.body.includes("Friday at 7")),
    "approved email never reached outbox"
  )
  await session.sees("Sent the note to Priya.")
  session.model.override = undefined
  await checkState(session, "approval-card-sent", { expectArea: "home" })

  // 5. Create views: seed a project + issue via shared core and inspect Create, Issues, and Pulls
  const createdProj = await session.change({
    op: "project.create",
    project: { name: "Billing Service", prefix: "BILL", repos: [{ repo: "acme/billing-service" }] },
  })
  assert.ok(createdProj.made, "failed to create project: " + createdProj.error)
  const createdIssue = await session.change({
    op: "issue.create",
    issue: { title: "Fix Stripe webhook retry loop", project: createdProj.made },
  })
  assert.ok(createdIssue.made, "failed to create issue: " + createdIssue.error)

  await session.area("Create")
  await page.getByRole("navigation", { name: "Create" }).getByText("Billing Service").first().waitFor({ state: "visible" })
  await checkState(session, "create-home", { expectArea: "code" })

  await page.getByRole("navigation", { name: "Create" }).getByRole("button", { name: /^Issues/ }).first().click()
  await main.getByText("Fix Stripe webhook retry loop").first().waitFor({ state: "visible" })
  await checkState(session, "create-issues", { expectArea: "code" })

  await main.getByText("Fix Stripe webhook retry loop").first().click()
  const commentBox = page.getByRole("textbox", { name: "Comment" })
  await commentBox.waitFor({ state: "visible" })
  await commentBox.fill("Confirmed retryDelay resets inside loop.")
  await commentBox.press("Enter")
  await page.getByText("Confirmed retryDelay resets inside loop.").first().waitFor({ state: "visible" })
  await checkState(session, "create-issue-commented", { expectArea: "code" })
  await page.keyboard.press("Escape")

  await commentBox.waitFor({ state: "hidden" })
  await page.getByRole("navigation", { name: "Create" }).getByRole("button", { name: /^Pull requests/ }).click()
  await main.getByText("No pull requests", { exact: true }).waitFor({ state: "visible" })
  await checkState(session, "create-pulls", { expectArea: "code" })
}
