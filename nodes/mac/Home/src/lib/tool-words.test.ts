import { expect, it } from "vitest"
import { actionWords, missingApp, stepTitle, stepWords } from "./tool-words"

it.each([
  ["Google Calendar GOOGLECALENDAR_EVENTS_LIST: done", "Google Calendar", "Checked Google Calendar"],
  ["Gmail GMAIL_FETCH_EMAILS: read 40 (stopped early: limit), 12 matched", "Gmail", "Read 40 in Gmail"],
  ["GMAIL_SEND_EMAIL: done", "Gmail", "Sent from Gmail"],
  ["GMAIL_SEND_EMAIL: unconfirmed, it may have gone through", "Gmail", "Sending from Gmail: not confirmed"],
  ["GMAIL_SEND_EMAIL: Stopped before the step was sent.", "Gmail", "Sending from Gmail: Stopped before the step was sent"],
  ["GMAIL_TRASH_MESSAGES: I stopped after 1 of 3 emails.", "Gmail", "Removing from Gmail: I stopped after 1 of 3 emails"],
  ["GMAIL_CREATE_EMAIL_DRAFT: done", "Gmail", "Saved a draft in Gmail"],
  ["Slack SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL: failed (channel C0123 not_found)", "Slack", "Couldn’t send from Slack"],
  ["Gmail: asked to GMAIL_BATCH_MODIFY_MESSAGES 14 emails", "Gmail", "Updating Gmail: asked you first"],
  ["GOOGLECALENDAR_DELETE_EVENT: done", "Google Calendar", "Removed from Google Calendar"],
  ["ACME_RUN_THING: done", "Acme", "Used Acme"],
])("says %s in plain words", (summary, app, text) => {
  expect(actionWords(summary)).toEqual({ app, text })
})

it("keeps what already reads well", () => {
  expect(actionWords("Adding Dentist to your calendar: done")).toEqual({ text: "Adding Dentist to your calendar" })
  expect(["add_task: done", "add_event: done", "set_timer: done", "inbox_cleanup: failed"].map((summary) => actionWords(summary).text)).toEqual(["Added a to-do", "Added to your calendar", "Set timer", "Inbox cleanup: failed"])
  expect(actionWords("remembered a preference")).toEqual({ text: "remembered a preference" })
  expect(stepWords("Opening the renewal on dmv.ca.gov")).toBe("Opening the renewal on dmv.ca.gov")
  expect(stepWords("figuring it out")).toBe("figuring it out")
})

it("says a connector's step in plain words", () => {
  expect(stepWords("googlecalendar events list")).toBe("Checking Google Calendar")
  expect(stepWords("Reading gmail fetch emails")).toBe("Checking Gmail")
  expect(stepWords("gmail send email")).toBe("Sending from Gmail")
  expect(stepWords("System: GMAIL_FETCH_EMAILS")).toBe("System: Checking Gmail")
})

it("says a step of a shared conversation by how it went, and keeps what isn't a tool's name", () => {
  expect((["started", "done", "failed"] as const).map((state) => stepTitle("Google Calendar: events list", state))).toEqual(["Checking Google Calendar", "Checked Google Calendar", "Couldn’t check Google Calendar"])
  expect(stepTitle("Read all of Gmail: fetch emails", "done")).toBe("Checked Gmail")
  expect(stepTitle("Add task: Call the plumber", "done")).toBe("Add task: Call the plumber")
  expect(stepTitle("Checked his connected apps", "done")).toBe("Checked his connected apps")
})

it("knows which app an answer couldn't reach", () => {
  const failed = (summary: string) => missingApp({ text: "I couldn't check.", actions: [{ summary }] })
  expect(failed("Google Calendar GOOGLECALENDAR_EVENTS_LIST: failed (No connected account found for user u1)")).toEqual({ slug: "googlecalendar", name: "Google Calendar" })
  expect(failed("Acme ACME_LIST: failed (401 Unauthorized)")).toEqual({ slug: "acme", name: "Acme" })
  expect(failed("Gmail GMAIL_FETCH_EMAILS: failed (503)")).toBeUndefined()
  expect(failed("Gmail GMAIL_FETCH_EMAILS: done")).toBeUndefined()
  expect(missingApp({ text: "Slack isn’t connected yet. Connect it in Settings." })?.slug).toBe("slack")
  expect(missingApp({ text: "Neither Slack nor Gmail is connected, so connect your accounts." })).toBeUndefined()
  expect(missingApp({ text: "Priya wrote in Slack that the deck is done." })).toBeUndefined()
})
