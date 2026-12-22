import { describe, expect, it } from "vitest"
import type { RemyState } from "@/bridge/client"
import type { FeedItem, Suggestion } from "@/bridge/types"
import { inboxItems } from "./inbox"

const invite = (id: string): FeedItem => ({ id, app: "googlecalendar", kind: "invite", title: "All hands", at: 0 })
const offer = (event: string): Suggestion => ({ id: "calendar.connect:" + event, kind: "offer", title: "All hands", at: 0, rule: { id: "calendar.connect", label: "Upcoming Calendar invitations" }, source: [{ from: { name: "Google Calendar" }, app: "googlecalendar", text: "All hands", at: 0 }] })
const state = (feed: FeedItem[], suggestions: Suggestion[]) => ({ feed, suggestions, confirms: [], stale: {}, writing: {}, replyEdits: {}, snoozed: {}, mail: null, proactive: null }) as unknown as RemyState

describe("what waits on Home", () => {
  it("shows an invite once, not again as an offer to answer it", () => {
    const soon: Suggestion = { ...offer("event-1"), id: "calendar.rsvp:event-1", rule: { id: "calendar.rsvp", label: "Unanswered invites" } }
    const { suggestions, count } = inboxItems(state([invite("event-1")], [offer("event-1"), soon, offer("event-2")]))
    expect(suggestions.map(({ id }) => id)).toEqual(["calendar.connect:event-2"])
    expect(count).toBe(2)
  })
})
