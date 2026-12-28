import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import type { ActivityItem, Bridge, FeedItem, Inbound, Outbound } from "./types"

function harness() {
  let push: (message: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  return { client, push: (message: object) => push(message as Inbound), outbound }
}

const item = (id: string, at: number): ActivityItem => ({ id, at, app: "Calendar", text: id, undoable: true })
const reply = (id: string): FeedItem => ({ id, at: 1, app: "gmail", title: id, kind: "reply" })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("RemyClient", () => {
  it("retires a lookup that predates disconnect and keeps old apps out of a new Home", () => {
    const { client, push, outbound } = harness()
    const settings = { epoch: "old", account_key: "old", hotkey: "", apps: [] }
    push({ type: "settings", settings })
    push({ type: "connection", state: "online" })
    const lookup = () => outbound.filter((m) => m.type === "apps.list").at(-1)!.id
    const old = lookup()
    const disconnect = client.send({ type: "apps.disconnect", slug: "slack" }, "settings")
    push({ type: "apps", id: disconnect, apps: [] })
    expect(lookup()).not.toBe(old)
    const gmail = { name: "Gmail", slug: "gmail", status: "connected" }
    push({ type: "apps", id: lookup(), apps: [gmail] })
    push({ type: "apps", id: old, apps: [] })
    expect(client.state.apps).toEqual([gmail])
    push({ type: "settings", settings: { ...settings, epoch: "new", account_key: "" } })
    expect(client.state.apps).toEqual([])
    expect(client.state.loaded.apps).toBe(false)
    push({ type: "settings", settings: { ...settings, epoch: "new", account_key: "new" } })
    push({ type: "apps", id: lookup(), apps: [] })
    expect(client.state.loaded.apps).toBe(true)
  })

  it("settles a Settings disconnect without treating its old app list as current", () => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    const lookup = () => outbound.filter((m) => m.type === "apps.list").at(-1)!.id
    const gmail = { slug: "gmail", name: "Gmail", status: "connected" }
    const slack = { slug: "slack", name: "Slack", status: "connected" }
    push({ type: "apps", id: lookup(), apps: [slack] })
    const disconnect = client.send({ type: "apps.disconnect", slug: "slack" }, "settings")
    push({ type: "apps", apps: [gmail] })
    const previous = lookup()
    push({ type: "apps", id: disconnect, apps: [] })
    expect(client.state.apps).toEqual([gmail])
    expect(client.state.stale.apps).toBeDefined()
    expect(lookup()).not.toBe(previous)
    push({ type: "apps", id: lookup(), apps: [gmail] })
    push({ type: "apps", id: disconnect, apps: [] })
    expect(client.state.apps).toEqual([gmail])
    expect(client.state.stale.apps).toBeUndefined()
    vi.advanceTimersByTime(16_000)
    expect(client.state.errors.settings).toBeUndefined()
  })

  it("does not replace a Gmail link push with a superseded app list or a partial push", () => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    push({ type: "settings", settings: { epoch: "one", connect_email: true, hotkey: "", apps: [] } })
    const lookup = () => outbound.filter((m) => m.type === "apps.list").at(-1)!.id
    const old = lookup()
    const gmail = { slug: "gmail", name: "Gmail", status: "connected" }
    const slack = { slug: "slack", name: "Slack", status: "connected" }
    push({ type: "apps", apps: [gmail] })
    push({ type: "apps", id: old, apps: [slack] })
    expect(client.state.apps).toEqual([gmail])
    push({ type: "apps", apps: [slack] })
    expect(lookup()).not.toBe(old)
    expect(client.state.stale.apps).toBeDefined()
    push({ type: "apps", id: lookup(), apps: [slack] })
    expect(client.state.stale.apps).toBeUndefined()
    expect(client.state.apps).toEqual([slack])
  })

  it.each(["timeout", "replacement", "disconnect", "page", "clear", "epoch", "account", "connected"])(
    "ignores a late app sign-in URL after %s", (reason) => {
      const { client, push, outbound } = harness()
      const settings = { account_key: "one", epoch: "a", hotkey: "", apps: [] }
      push({ type: "settings", settings })
      push({ type: "connection", state: "online" })
      const signIn = () => client.send({ type: "apps.connect", slug: "gmail" }, "connect-gmail")
      const old = signIn()
      switch (reason) {
        case "timeout": vi.advanceTimersByTime(91_000); break
        case "replacement": signIn(); break
        case "disconnect": push({ type: "connection", state: "connecting" }); push({ type: "connection", state: "online" }); break
        case "page": client.dispose(); client.start(); break
        case "clear": push({ type: "snapshot.clear" }); break
        case "epoch": push({ type: "settings", settings: { ...settings, epoch: "b" } }); break
        case "account": push({ type: "settings", settings: { ...settings, account_key: "two" } }); break
        case "connected": push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }); break
      }
      push({ type: "apps.connect", id: old, url: "https://example.com/late" })
      expect(outbound.filter((m) => m.type === "open")).toEqual([])
      expect(client.state.link).toBeFalsy()
    },
  )

  it("opens each current app sign-in once, independently of other apps", () => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    const signIn = (slug: string) => client.send({ type: "apps.connect", slug }, "settings")
    const old = signIn("gmail")
    const other = signIn("slack")
    const current = signIn("gmail")
    for (const id of [old, other, current, current]) push({ type: "apps.connect", id, url: "https://example.com/" + id })
    expect(outbound.filter((m) => m.type === "open").map((m) => m.target)).toEqual([other, current].map((id) => "https://example.com/" + id))
  })

  it.each(["offline", "connecting"] as const)("says why an app sign-in pressed while %s didn't go out", (state) => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    push({ type: "connection", state })
    const sent = outbound.length
    client.send({ type: "apps.connect", slug: "slack" }, "settings")
    client.connectApp("gmail")
    expect(outbound.slice(sent).filter((m) => m.type === "apps.connect")).toEqual([])
    expect(client.state.errors.settings).toMatch(/Can't reach Remy's servers/)
    expect(client.state.errors["connect-gmail"]).toMatch(/Can't reach Remy's servers/)
    push({ type: "connection", state: "online" })
    client.connectApp("gmail")
    expect(outbound.filter((m) => m.type === "apps.connect").map((m) => "slug" in m && m.slug)).toEqual(["gmail"])
    expect(client.state.errors["connect-gmail"]).toBeUndefined()
  })

  it("asks the Mac to reconnect now on Try again, instead of redrawing Home", () => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    push({ type: "connection", state: "connecting", retry_at: Date.now() + 30_000 })
    expect(client.state).toMatchObject({ connection: "offline", retryAt: Date.now() + 30_000 })
    const before = outbound.length
    client.reconnect()
    expect(outbound.slice(before).map((m) => m.type)).toEqual(["reconnect"])
    expect(client.state.retryAt).toBe(Date.now())
  })

  it("keeps an answer given again after a reconnect in its place", () => {
    const { client, push } = harness()
    const turn = (id: string, at: number) => ({ id, who: "remy" as const, text: id, conversation: "mac", at })
    push({ type: "turn", turn: turn("first", 1) })
    push({ type: "turn", turn: turn("second", 2) })
    push({ type: "turn", turn: { ...turn("first", 1), text: "First, again" } })
    expect(client.state.turns.map((t) => t.text)).toEqual(["First, again", "second"])
  })

  it("puts an answer missed while offline where it belongs, or leaves it to the earlier page", () => {
    const { client, push, outbound } = harness()
    const turn = (id: string, at: number) => ({ id, who: "remy" as const, text: id, conversation: "chat", at })
    push({ type: "connection", state: "online" })
    push({ type: "history", id: outbound.find((m) => m.type === "history.get")!.id, turns: [turn("before", 10), turn("after", 30)], more: true })
    push({ type: "turn", turn: turn("missed", 20) })
    push({ type: "turn", turn: turn("ancient", 1) })
    push({ type: "turn", turn: turn("newest", 40) })
    expect(client.state.turns.map((t) => t.id)).toEqual(["before", "missed", "after", "newest"])
  })

  it("loads earlier turns from the page it has, not from an older answer that came first", () => {
    const { client, push, outbound } = harness()
    const turn = (id: string, at: number) => ({ id, who: "remy" as const, text: id, conversation: "chat", at })
    push({ type: "connection", state: "online" })
    push({ type: "turn", turn: turn("ancient", 1) })
    push({ type: "turn", turn: turn("missed", 25) })
    push({ type: "history", id: outbound.find((m) => m.type === "history.get")!.id, turns: [turn("before", 10), turn("after", 30)], more: true })
    expect(client.state.turns.map((t) => t.id)).toEqual(["before", "missed", "after"])
    client.loadEarlier()
    expect(outbound.at(-1)).toMatchObject({ type: "history.get", before: "before" })
  })

  it("says Connecting, not Offline, through a slow first connection that hasn't failed", () => {
    const { client, push } = harness()
    push({ type: "connection", state: "connecting" })
    vi.advanceTimersByTime(7_000)
    expect(client.state.connection).toBe("connecting")
    push({ type: "connection", state: "online" })
    vi.advanceTimersByTime(60_000)
    expect(client.state.connection).toBe("online")
  })

  it("says Offline once the first connection has failed and 5 seconds have passed, in either order", () => {
    const early = harness()
    early.push({ type: "connection", state: "connecting", retry_at: Date.now() + 1_000 })
    expect(early.client.state.connection).toBe("connecting")
    vi.advanceTimersByTime(5_000)
    expect(early.client.state.connection).toBe("offline")
    const late = harness()
    late.push({ type: "connection", state: "connecting" })
    vi.advanceTimersByTime(8_000)
    late.push({ type: "connection", state: "connecting", retry_at: Date.now() + 1_000 })
    expect(late.client.state.connection).toBe("offline")
  })

  it("stops saying Connecting after 20 seconds when the Mac reports nothing at all", () => {
    const { client } = harness()
    vi.advanceTimersByTime(19_000)
    expect(client.state.connection).toBe("connecting")
    vi.advanceTimersByTime(1_000)
    expect(client.state.connection).toBe("offline")
  })

  it("opens an app's sign-in page that took a minute to arrive, while he still waits for it", () => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    const slow = client.send({ type: "apps.connect", slug: "github" })
    const dismissed = client.send({ type: "apps.connect", slug: "slack" })
    vi.advanceTimersByTime(60_000)
    expect(client.state.connectingApps.github.phase).toBe("opening")
    expect(client.state.errors["connect-github"]).toBeUndefined()
    client.cancelCheck("slack")
    push({ type: "apps.connect", id: slow, url: "https://example.com/github" })
    push({ type: "apps.connect", id: dismissed, url: "https://example.com/slack" })
    expect(outbound.filter((m) => m.type === "open").map((m) => m.target)).toEqual(["https://example.com/github"])
  })

  it("ends a sign-in page that never arrives, or that a dropped connection lost, and says so", () => {
    const { client, push, outbound } = harness()
    push({ type: "connection", state: "online" })
    const late = client.send({ type: "apps.connect", slug: "github" })
    vi.advanceTimersByTime(90_000)
    expect(client.state.connectingApps).toEqual({})
    expect(client.state.errors["connect-github"]).toBe("The sign-in page didn't open in time. Try again in a minute.")
    push({ type: "apps.connect", id: late, url: "https://example.com/late" })
    client.send({ type: "apps.connect", slug: "slack" })
    push({ type: "connection", state: "connecting", retry_at: Date.now() + 1_000 })
    expect(client.state.connectingApps).toEqual({})
    expect(client.state.errors["connect-slack"]).toMatch(/lost its connection before the sign-in page opened/)
    expect(outbound.filter((m) => m.type === "open")).toEqual([])
  })

  it("sends only the chosen mail action and blocks a second choice until the matching response", async () => {
    const { client, push, outbound } = harness()
    const suggestion = { id: "invite", kind: "offer", title: "Open house", at: 1, mail_actions: [{ kind: "rsvp", label: "RSVP" }, { kind: "calendar", label: "Add to Calendar" }] }
    push({ type: "suggestions", suggestions: [suggestion] })
    const accepted = client.acceptMailAction("invite", "rsvp")
    expect(outbound.at(-1)).toEqual({ type: "suggestion.act", id: expect.any(String), suggestion: "invite", action: "accept", mail_action: "rsvp" })
    const id = outbound.at(-1)!.id
    expect(await client.acceptMailAction("invite", "calendar")).toBeUndefined()
    expect(outbound.at(-1)!.id).toBe(id)
    push({ type: "suggestions", id: "unrelated", suggestions: [suggestion] })
    vi.advanceTimersByTime(16_000)
    expect(client.state.writing["suggestion-invite"]).toBe(true)
    push({ type: "suggestions", id, suggestions: [suggestion] })
    expect(await accepted).toMatchObject({ suggestions: [suggestion] })
    expect(client.state.suggestions).toEqual([suggestion])
    expect(client.state.writing["suggestion-invite"]).toBe(false)
  })

  it("drops the offer to answer an invite he accepted, before offers are sent again", () => {
    const { client, push } = harness()
    const offer = (id: string) => ({ id, kind: "nudge", title: "All hands", at: 1 })
    push({ type: "suggestions", suggestions: ["calendar.rsvp:event-1", "calendar.connect:event-1", "calendar.rsvp:event-2"].map(offer) })
    push({ type: "feed", accepted: "event-1" })
    expect(client.state.suggestions.map(({ id }) => id)).toEqual(["calendar.rsvp:event-2"])
  })

  it("clears a composer draft only after a matching acceptance, never on a rejected local turn", async () => {
    const { client, push, outbound } = harness()
    client.setComposerDraft("Saved draft")
    const rejected = client.submitDraft()
    const id = outbound.at(-1)!.id
    push({ type: "ok", id: "unrelated" })
    push({ type: "turn", turn: { id, who: "you", via: "typed", text: "Saved draft", conversation: "mac-local-id", at: 1 } })
    expect(client.state.writing["composer-request"]).toBe(true)
    push({ type: "run", id, state: "failed" })
    await rejected
    expect(client.state.composerDraft).toBe("Saved draft")
    expect(client.state.errors["composer-request"]).toContain("didn't accept")
    const pending = client.submitDraft()
    client.setComposerDraft("A newer draft")
    push({ type: "ok", id: outbound.at(-1)!.id })
    await pending
    expect(client.state.composerDraft).toBe("A newer draft")
    const accepted = client.submitDraft()
    expect(outbound.at(-1)).toMatchObject({ type: "request", text: "A newer draft", receipt: true })
    push({ type: "ok", id: outbound.at(-1)!.id })
    await accepted
    expect(client.state.composerDraft).toBe("")
  })

  it("names the one card waiting from the first letter of a typed yes until it was sent, and no other", async () => {
    const { client, push, outbound } = harness()
    const card = (id: string) => push({ type: "confirm", id, prompt: id, kind: "send", expires_at: Date.now() + 60_000 })
    const yes = async () => {
      const pending = client.submitDraft()
      const request = outbound.filter((m) => m.type === "request").at(-1) as { id: string; card?: string }
      push({ type: "ok", id: request.id })
      await pending
      return request.card
    }
    client.setComposerDraft("Y")
    card("lunch")
    client.setComposerDraft("Yes")
    expect(await yes()).toBeUndefined()
    client.setComposerDraft("Yes")
    expect(await yes()).toBe("lunch")
    client.setComposerDraft("Yes")
    push({ type: "confirm.cleared", id: "lunch", outcome: "no" })
    card("dinner")
    expect(await yes()).toBeUndefined()
    card("drinks")
    client.setComposerDraft("Yes")
    expect(await yes()).toBeUndefined()
  })

  it("preserves an Ask Remy draft edited back to the submitted value", async () => {
    const { client, push, outbound } = harness()
    client.setComposerDraft("First")
    const pending = client.submitDraft()
    const id = outbound.at(-1)!.id
    client.setComposerDraft("Second")
    client.setComposerDraft("First")
    push({ type: "ok", id })
    await pending
    expect(client.state.composerDraft).toBe("First")
  })

  it("preserves the draft when composition starts while awaiting acceptance", async () => {
    const { client, push, outbound } = harness()
    client.setComposerDraft("First")
    const pending = client.submitDraft()
    client.beginComposerDraftEdit()
    push({ type: "ok", id: outbound.at(-1)!.id })
    await pending
    expect(client.state.composerDraft).toBe("First")
  })

  it("keeps voice previews out of the submitted draft and its edit history", async () => {
    const { client, push, outbound } = harness()
    client.setComposerDraft("Saved draft")
    const pending = client.submitDraft()
    const id = outbound.at(-1)!.id
    push({ type: "voice", state: "listening", partial: "Spoken preview" })
    expect(client.state.voice.partial).toBe("Spoken preview")
    expect(client.state.composerDraft).toBe("Saved draft")
    push({ type: "ok", id })
    await pending
    expect(client.state.composerDraft).toBe("")
    expect(client.state.voice.partial).toBe("Spoken preview")
  })

  it("never clears a draft when accepting an explicit composer prompt", async () => {
    const { client, push, outbound } = harness()
    client.setComposerDraft("Repeat this")
    const pending = client.submitDraft("Repeat this")
    expect(outbound.at(-1)).toMatchObject({ type: "request", text: "Repeat this", via: "typed", receipt: true })
    push({ type: "ok", id: outbound.at(-1)!.id })
    await pending
    expect(client.state.composerDraft).toBe("Repeat this")
  })

  it("clears only confirmed edits and keeps stale snapshots from undoing send outcomes", async () => {
    const { client, push, outbound } = harness()
    const items = ["sent", "failed", "unsure"].map(reply)
    push({ type: "feed", items })
    for (const { id } of items) client.setReplyDraft(id, `Edited ${id}`)
    push({ type: "connection", state: "online" })
    push({ type: "features", types: ["gmail.review.v1"] })
    const reviews = await Promise.all(items.map(async ({ id }) => {
      const pending = client.reviewReply({ item: id, text: client.state.replyEdits[id], seen: [] })
      push({ type: "feed.review", id: outbound.at(-1)!.id, review: { ticket: crypto.randomUUID(), from: "me@example.test", to: ["dana@example.test"], messages: [{ id: "q1", from: "dana@example.test", at: 1, sent: false, text: "Lunch?" }] } })
      return pending
    }))
    const sending = client.sendReplies(items.map(({ id }) => ({ item: id, text: client.state.replyEdits[id] })), "bulk-send", reviews)
    const id = outbound.at(-1)!.id
    push({ type: "feed", id: "different-id", items })
    expect(client.state.writing["bulk-send"]).toBe(true)
    push({ type: "feed", id, sent: ["sent"], failed: [{ item: "failed", error: "Rejected" }, { item: "unsure", error: "Unconfirmed", maybe_sent: true }] })
    await sending
    push({ type: "feed", items })
    expect(client.state.replyEdits).toEqual({ failed: "Edited failed", unsure: "Edited unsure" })
    expect(client.state.feed.map((item) => [item.id, item.maybe_sent])).toEqual([["failed", undefined], ["unsure", true]])
    expect(client.state.errors["bulk-send"]).toBe("Rejected")
  })

  it("keeps the edit and requires checking the app after a send times out", async () => {
    const { client, push, outbound } = harness()
    const items = [reply("reply")]
    push({ type: "feed", items })
    client.setReplyDraft("reply", "My edit")
    push({ type: "connection", state: "online" })
    push({ type: "features", types: ["gmail.review.v1"] })
    const reviews = await Promise.all(items.map(async ({ id }) => {
      const pending = client.reviewReply({ item: id, text: client.state.replyEdits[id], seen: [] })
      push({ type: "feed.review", id: outbound.at(-1)!.id, review: { ticket: crypto.randomUUID(), from: "me@example.test", to: ["dana@example.test"], messages: [{ id: "q1", from: "dana@example.test", at: 1, sent: false, text: "Lunch?" }] } })
      return pending
    }))
    const sending = client.sendReplies([{ item: "reply", text: "My edit" }], "feed-reply", reviews)
    const id = outbound.at(-1)!.id
    vi.advanceTimersByTime(75_000)
    expect(await sending).toBeUndefined()
    push({ type: "feed", items })
    expect(client.state.feed[0]?.maybe_sent).toBe(true)
    expect(client.state.replyEdits.reply).toBe("My edit")
    push({ type: "feed", id, sent: ["reply"] })
    expect(client.state.feed).toEqual([])
    expect(client.state.replyEdits.reply).toBeUndefined()
  })

  it("retries only the selected email, dedupes pending detail reads and preserves the draft and snippet on failure", () => {
    const { client, push, outbound } = harness()
    const selected = { ...reply("gmail:work:1"), snippet: "The original snippet", draft: "Generated draft" }
    const other = reply("gmail:personal:1")
    push({ type: "connection", state: "online" })
    const feedRead = outbound.find((message) => message.type === "feed.get")!
    push({ type: "feed", id: feedRead.id, items: [selected, other] })
    client.setReplyDraft(selected.id, "My edited draft")

    client.loadFeedDetail(selected.id)
    const first = outbound.at(-1)!
    client.loadFeedDetail(selected.id)
    expect(outbound.at(-1)).toBe(first)
    client.loadFeedDetail(other.id)
    const second = outbound.at(-1)!
    expect(first).toMatchObject({ type: "feed.detail", item: selected.id })
    expect(second).toMatchObject({ type: "feed.detail", item: other.id })

    push({ type: "error", id: first.id, error: "That didn't work. Try again in a moment." })
    expect(client.state.errors).toEqual({ "feed-detail-gmail:work:1": "That didn't work. Try again in a moment." })
    expect(client.state.feed).toEqual([selected, other])
    expect(client.state.replyEdits[selected.id]).toBe("My edited draft")
    client.loadFeedDetail(selected.id)
    const retry = outbound.at(-1)!
    expect(retry).toMatchObject({ type: "feed.detail", item: selected.id })
    expect(retry.id).not.toBe(first.id)
    expect(outbound.filter((message) => message.type === "feed.get")).toEqual([feedRead])
    expect(client.state.errors).toEqual({})

    const thread = [{ from: { name: "Sam" }, text: "Full email", at: 1 }]
    push({ type: "feed.detail", id: retry.id, item: { ...other, thread } })
    expect(client.state.feed).toEqual([selected, other])
    push({ type: "feed.detail", id: retry.id, item: { ...selected, thread } })
    push({ type: "feed.detail", id: second.id, item: { ...other, thread } })
    expect(client.state.feed).toEqual([{ ...selected, thread }, { ...other, thread }])
    expect(client.state.replyEdits[selected.id]).toBe("My edited draft")
  })

  it("uses the existing timeout and ignores expired detail replies before and after retry", () => {
    const { client, push, outbound } = harness()
    const selected = reply("gmail:work:1")
    push({ type: "feed", items: [selected] })
    client.loadFeedDetail(selected.id)
    const first = outbound.at(-1)!
    vi.advanceTimersByTime(15_000)
    const target = "feed-detail-gmail:work:1"
    expect(client.state.errors[target]).toBe("Can't reach Remy's servers. It retries on its own; try again once it's back.")

    const stale = { type: "feed.detail", id: first.id, item: { ...selected, thread: [{ text: "Stale" }] } }
    push(stale)
    expect(client.state.feed).toEqual([selected])
    client.loadFeedDetail(selected.id)
    const retry = outbound.at(-1)!
    expect(retry.id).not.toBe(first.id)
    push(stale)
    push({ type: "error", id: first.id, error: "That item has gone; refresh the feed." })
    expect(client.state.errors).toEqual({})
    expect(client.state.feed).toEqual([selected])
    expect(client.state.unavailableFeedDetails).toEqual({})
    const thread = [{ from: { name: "Sam" }, text: "Current", at: 1 }]
    push({ type: "feed.detail", id: retry.id, item: { ...selected, thread } })
    push(stale)
    expect(client.state.feed).toEqual([{ ...selected, thread }])
  })

  it("keeps a Slack detail failure separate from actions on the conversation", () => {
    const { client, push, outbound } = harness()
    const selected: FeedItem = { id: "slack:1", app: "slack", at: 1, title: "Slack message", kind: "mention" }
    push({ type: "feed", items: [selected] })
    client.loadFeedDetail(selected.id)
    const first = outbound.at(-1)!
    push({ type: "error", id: first.id, error: "That didn't work. Try again in a moment." })
    expect(client.state.errors).toEqual({ "feed-detail-slack:1": "That didn't work. Try again in a moment." })
    client.loadFeedDetail(selected.id)
    expect(outbound.at(-1)).toMatchObject({ type: "feed.detail", item: selected.id })
    expect(outbound.at(-1)!.id).not.toBe(first.id)
    expect(client.state.errors).toEqual({})
  })

  it("refreshes the feed without retrying or reopening an explicitly unavailable email", () => {
    const { client, push, outbound } = harness()
    const selected = { ...reply("gmail:work:1"), url: "https://mail.google.com/", snippet: "Last known snippet" }
    push({ type: "connection", state: "online" })
    const feedRead = outbound.find((message) => message.type === "feed.get")!
    push({ type: "feed", id: feedRead.id, items: [selected] })
    client.setReplyDraft(selected.id, "My edited draft")
    client.loadFeedDetail(selected.id)
    const first = outbound.at(-1)!
    push({ type: "error", id: first.id, error: "That item has gone; refresh the feed." })
    const refresh = outbound.at(-1)!
    expect(refresh).toMatchObject({ type: "feed.get" })
    expect(refresh.id).not.toBe(feedRead.id)
    expect(client.state.errors).toEqual({})
    client.loadFeedDetail(selected.id)
    expect(outbound.at(-1)).toBe(refresh)
    push({ type: "feed", id: refresh.id, items: [] })
    expect(client.state.feed).toEqual([])
    expect(client.state.unavailableFeedDetails[selected.id]).toEqual({ item: selected, reason: "missing" })
    expect(client.state.replyEdits[selected.id]).toBe("My edited draft")
    expect(outbound.filter((message) => message.type === "open")).toEqual([])
  })

  it("loads a previously unavailable email once an Inbox snapshot includes it again", () => {
    const { client, push, outbound } = harness()
    const selected = reply(`gmail:${"a".repeat(64)}:1`)
    const other = reply(`gmail:${"b".repeat(64)}:1`)
    push({ type: "connection", state: "online" })
    push({ type: "feed", id: outbound.find((message) => message.type === "feed.get")!.id, items: [selected, other] })
    client.setReplyDraft(selected.id, "My edited draft")
    client.loadFeedDetail(selected.id)
    push({ type: "error", id: outbound.at(-1)!.id, error: "That item has gone; refresh the feed." })
    const refresh = outbound.at(-1)!
    push({ type: "feed", sent: [] })
    expect(client.state.unavailableFeedDetails[selected.id]?.item).toEqual(selected)
    push({ type: "feed", id: refresh.id, items: [other] })
    expect(client.state.unavailableFeedDetails[selected.id]?.item).toEqual(selected)
    push({ type: "feed", items: [selected, other] })
    expect(client.state.unavailableFeedDetails).toEqual({})
    client.loadFeedDetail(selected.id)
    expect(outbound.at(-1)).toMatchObject({ type: "feed.detail", item: selected.id })
    expect(client.state.replyEdits[selected.id]).toBe("My edited draft")
  })

  it("retains the unavailable card if a feed push removes the selected email before its detail error", () => {
    const { client, push, outbound } = harness()
    const selected = { ...reply("gmail:work:1"), snippet: "Original snippet" }
    push({ type: "connection", state: "online" })
    push({ type: "feed", id: outbound.find((message) => message.type === "feed.get")!.id, items: [selected] })
    client.loadFeedDetail(selected.id)
    const request = outbound.at(-1)!
    push({ type: "feed", items: [] })
    push({ type: "error", id: request.id, error: "That item has gone; refresh the feed." })
    expect(client.state.unavailableFeedDetails[selected.id]?.item).toEqual(selected)
    expect(client.state.errors).toEqual({})
    expect(outbound.at(-1)).toMatchObject({ type: "feed.get" })
  })

  it.each([
    ["That Gmail mailbox isn't connected. Refresh Inbox to see mail from connected accounts.", "disconnected"],
    ["That Gmail card is out of date. Refresh Inbox and choose an email again.", "outdated"],
  ])("refreshes Inbox rather than retrying when Gmail detail is %s", (error, reason) => {
    const { client, push, outbound } = harness()
    const selected = reply("gmail:work:1")
    push({ type: "connection", state: "online" })
    push({ type: "feed", id: outbound.find((message) => message.type === "feed.get")!.id, items: [selected] })
    client.loadFeedDetail(selected.id)
    push({ type: "error", id: outbound.at(-1)!.id, error })
    const refresh = outbound.at(-1)!
    expect(refresh).toMatchObject({ type: "feed.get" })
    expect(client.state.unavailableFeedDetails[selected.id]).toEqual({ item: selected, reason })
    expect(client.state.errors).toEqual({})
    if (reason === "outdated") {
      push({ type: "feed", id: refresh.id, items: [selected] })
      expect(client.state.unavailableFeedDetails[selected.id]?.reason).toBe("outdated")
    }
    client.loadFeedDetail(selected.id)
    expect(outbound.at(-1)).toBe(refresh)
    push({ type: "feed", items: [] })
    push({ type: "feed", items: [selected] })
    expect(client.state.unavailableFeedDetails).toEqual({})
    client.loadFeedDetail(selected.id)
    expect(outbound.at(-1)).toMatchObject({ type: "feed.detail", item: selected.id })
  })

  it.each(["Couldn't check the Gmail connection. Try again.", "Couldn't open this Gmail item. Try again."])(
    "keeps transient Gmail detail errors retryable: %s", (error) => {
      const { client, push, outbound } = harness()
      const selected = reply("gmail:work:1")
      push({ type: "feed", items: [selected] })
      client.loadFeedDetail(selected.id)
      const first = outbound.at(-1)!
      push({ type: "error", id: first.id, error })
      expect(client.state.unavailableFeedDetails).toEqual({})
      expect(client.state.errors["feed-detail-gmail:work:1"]).toBe(error)
      client.loadFeedDetail(selected.id)
      expect(outbound.at(-1)).toMatchObject({ type: "feed.detail", item: selected.id })
      expect(outbound.at(-1)!.id).not.toBe(first.id)
      expect(outbound.some((m) => m.type === "feed.get")).toBe(false)
    },
  )

  it("reconciles late, matching undo receipts without restoring undone changes from a run replay", async () => {
    const { client, push, outbound } = harness()
    const run = { type: "run", id: "run", changes: [item("a", 1), item("b", 1)].map((i) => ({ app: i.app, text: i.text, activity: i.id })) }
    const undo = () => client.write({ type: "run.review", run: "run", keep: false, receipt: true }, "review-run", "run.reviewed", 60_000)
    push(run)
    const pending = undo()
    const id = outbound.at(-1)!.id
    push({ type: "run.reviewed", id, run: "different-run", undone: ["a"], remaining: [], retryable: false })
    expect(client.state.writing["review-run"]).toBe(true)
    vi.advanceTimersByTime(60_000)
    expect(await pending).toBeUndefined()
    push({ type: "run.reviewed", id, run: "run", undone: ["a"], remaining: ["b"], retryable: true })
    push(run)
    expect(client.state.runs[0]?.changes?.map((c) => c.activity)).toEqual(["b"])
    expect(client.state.errors["review-run"]).toBe("Some changes couldn't be undone. Try again.")
    const retry = undo()
    push({ type: "run.reviewed", id: outbound.at(-1)!.id, run: "run", undone: ["b"], remaining: [], retryable: false })
    expect((await retry)?.undone).toEqual(["b"])
    push(run)
    expect(client.state.runs[0]?.changes).toEqual([])
    expect(client.state.errors["review-run"]).toBeUndefined()
  })

  it("requires a delete receipt, drops older memory snapshots and restarts the current semantic search", async () => {
    const { client, push, outbound } = harness()
    const removed = { id: "old", text: "Bicycle repair" }
    const related = { id: "keep", text: "Our wheel shop" }
    client.loadMemory()
    const load = outbound.at(-1)!.id
    client.searchMemory("breakfast")
    const staleSearch = outbound.at(-1)!.id
    client.searchMemory("bicycles")
    const search = outbound.at(-1)!.id
    push({ type: "memory", id: staleSearch, facts: [removed] })
    expect(client.state.memorySearch).toBeNull()
    push({ type: "memory", id: search, facts: [removed, related] })
    expect(client.state.memorySearch?.facts).toHaveLength(2)

    const forgetting = client.write({ type: "memory.forget", ids: ["old"] }, "memory-forget", "memory")
    const id = outbound.at(-1)!.id
    push({ type: "memory", id, facts: [removed, related] })
    expect(client.state.writing["memory-forget"]).toBe(true)
    push({ type: "memory", id, forgotten: 1, facts: [related] })
    expect((await forgetting)?.forgotten).toBe(1)
    expect(outbound.at(-1)).toMatchObject({ type: "memory.list", query: "bicycles" })
    push({ type: "memory", id: load, facts: [removed, related] })
    push({ type: "memory", id: search, facts: [removed, related] })
    expect(client.state.facts).toEqual([related])
    expect(client.state.memorySearch).toBeNull()
    push({ type: "memory", id: outbound.at(-1)!.id, facts: [related] })
    expect(client.state.memorySearch).toEqual({ query: "bicycles", facts: [related] })
  })

  it("doesn't restore deleted messages from an overlapping history read or late turn", async () => {
    const { client, push, outbound } = harness()
    const removed = { id: "delete-me", conversation: "c", at: 1, who: "you", via: "typed", text: "a deleted message" }
    const kept = { ...removed, id: "keep-me", conversation: "other" }
    push({ type: "turn", turn: removed })
    client.loadHistory()
    const old = outbound.at(-1)!.id
    const deletion = client.write({ type: "history.delete", conversation: "c" }, "chat-delete", "history.deleted")
    push({ type: "history.deleted", id: outbound.at(-1)!.id, turns: [removed.id] })
    expect((await deletion)?.turns).toEqual([removed.id])
    push({ type: "history", id: old, turns: [removed, kept], more: false })
    push({ type: "turn", turn: removed })
    expect(client.state.turns).toEqual([kept])
  })

  it("prepends a single activity item, replaces on items", () => {
    const { client, push } = harness()
    push({ type: "activity", items: [item("a", 1)] })
    push({ type: "activity", item: item("b", 2) })
    expect(client.state.activity.map((a) => a.id)).toEqual(["b", "a"])
    push({ type: "activity", item: item("a", 3) })
    expect(client.state.activity.map((a) => a.id)).toEqual(["a", "b"])
    push({ type: "activity", items: [item("c", 4)] })
    expect(client.state.activity.map((a) => a.id)).toEqual(["c"])
  })

  it("keeps every list when a push leaves its array out", () => {
    const { client, push } = harness()
    push({ type: "activity", items: [item("a", 1)] })
    push({ type: "agenda", items: [{ id: "e", at: 1, title: "Standup", kind: "event" }] })
    for (const type of ["activity", "agenda", "quick", "feed", "apps", "suggestions", "features", "memory", "history", "tasks", "calendar", "feed.mutes", "history.deleted", "feed.detail", "turn"]) push({ type })
    push({ type: "activity", item: undefined })
    const s = client.state
    expect(s.activity.map((a) => a.id)).toEqual(["a"])
    expect(s.agenda.map((a) => a.id)).toEqual(["e"])
    for (const value of [s.turns, s.facts, s.quick, s.feed, s.partial, s.apps, s.suggestions, s.features, s.mutes, s.tasks?.lists, s.tasks?.tasks, s.calendar?.calendars, s.calendar?.events]) expect(Array.isArray(value)).toBe(true)
  })

  it("streams a TV scan, names a pairing from it, and clears both on cancel", () => {
    const { client, push, outbound } = harness()
    client.scanTv()
    const id = outbound.at(-1)!.id
    push({ type: "tv.found", id, tvs: [{ name: "Living Room TV", host: "10.0.0.2" }], done: false })
    expect(client.state.tv).toMatchObject({ scanning: true, found: [{ host: "10.0.0.2" }] })
    push({ type: "tv.found", id, tvs: [{ name: "Living Room TV", host: "10.0.0.2" }], done: true })
    expect(client.state.tv.scanning).toBe(false)
    client.pairTv("10.0.0.2")
    const pair = outbound.at(-1)!.id
    push({ type: "tv.pairing", id: pair, host: "10.0.0.2", state: "needs_debugging" })
    expect(client.state.tv.pairing).toEqual({ host: "10.0.0.2", name: "Living Room TV", state: "needs_debugging", message: undefined })
    vi.advanceTimersByTime(20_000)
    expect(client.state.errors.tv).toBeUndefined()
    client.cancelTv()
    push({ type: "tv.pairing", id: pair, host: "10.0.0.2", state: "connected" })
    expect(client.state.tv.pairing).toBeNull()
  })

  it("accepts only the current TV request through code entry, even after acknowledgement", () => {
    const { client, push, outbound } = harness()
    const host = "10.0.0.2"
    client.pairTv(host)
    const pair = outbound.at(-1)!.id
    push({ type: "tv.pairing", id: pair, host, state: "needs_code", length: 6 })
    client.sendTvCode(host, "A1B2C3")
    const id = outbound.at(-1)!.id
    push({ type: "ok", id })
    push({ type: "tv.pairing", host, state: "connected" })
    push({ type: "tv.pairing", id: pair, host, state: "connected" })
    expect(client.state.tv.pairing?.state).toBe("connecting")
    push({ type: "tv.pairing", id, host, state: "connected" })
    expect(client.state.tv.pairing?.state).toBe("connected")
  })

  it("puts a failure for an address the Mac couldn't use on the pairing in flight", () => {
    const { client, push, outbound } = harness()
    client.pairTv("8.8.8.8")
    push({ type: "tv.pairing", id: outbound.at(-1)!.id, host: "", state: "failed", message: "That isn't an address on this Wi-Fi." })
    expect(client.state.tv.pairing).toMatchObject({ host: "8.8.8.8", state: "failed", message: "That isn't an address on this Wi-Fi." })
  })

  it("opens the paused sheet once per month, though the brain repeats usage.paused after each request", () => {
    const { client, push } = harness()
    const usage = { plan: "pro", month: "2026-11", budget: { cents: 6000, limit: 6000 }, today: { cents: 0, guard: 400 }, speed: { cents: 0, allowance: 100 }, tasks: 9, percent: 100 }
    push({ type: "usage.paused", usage, live: { seconds: 60, limit: 42_000 }, resets_at: 1 })
    const first = client.state.planEvent
    expect(first?.kind).toBe("paused")
    expect(client.state.usage?.live?.seconds).toBe(60)
    vi.advanceTimersByTime(5)
    push({ type: "usage.paused", usage, resets_at: 1 })
    expect(client.state.planEvent).toBe(first)
    push({ type: "usage.paused", usage: { ...usage, month: "2026-12" }, resets_at: 2 })
    expect(client.state.planEvent).not.toBe(first)
    push({ type: "usage", usage: { ...usage, budget: { cents: 6000, limit: 6500 }, percent: 92 } })
    expect(client.state.usage?.percent).toBe(92)
  })

  it("shows the owner's spending limit until he has seen it, then again at the limit and for a new one", () => {
    const { client, push } = harness()
    const notice = (percent: number, limit = 5_000) => push({ type: "usage.notice", spending: { percent, limit }, resets_at: 7 })
    const shown = () => client.state.planEvent?.kind === "spending" ? client.state.planEvent.percent : undefined
    const ok = () => { if (client.state.planEvent?.kind === "spending") client.sawSpending(client.state.planEvent.key) }
    notice(81)
    expect(shown()).toBe(81)
    expect(client.state.usage).toBeNull()
    notice(85)
    expect(shown()).toBe(85)
    ok()
    notice(90)
    expect(shown()).toBeUndefined()
    notice(101)
    expect(shown()).toBe(101)
    ok()
    notice(102)
    notice(97)
    expect(shown()).toBeUndefined()
    notice(80, 9_000)
    expect(shown()).toBe(80)
  })

  it("keeps the Live minutes that usage.get carries beside the usage", () => {
    const { client, push } = harness()
    const usage = { plan: "pro", month: "2026-11", budget: { cents: 1200, limit: 6000 }, today: { cents: 0, guard: 400 }, speed: { cents: 0, allowance: 100 }, tasks: 2, percent: 20 }
    push({ type: "usage", id: "u1", usage, live: { seconds: 26_040, limit: 42_000 } })
    expect(client.state.usage?.live).toEqual({ seconds: 26_040, limit: 42_000 })
    push({ type: "usage", id: "u2", usage: null })
    expect(client.state.usage).toBeNull()
  })

  it("opens only the hosted billing URL for a pending, matching staging action", () => {
    const { client, push, outbound } = harness()
    const stripe = "https://checkout.stripe.com/c/pay/fixture"
    const opens = () => outbound.filter((message) => message.type === "open")
    push({ type: "features", types: ["usage.get", "billing.test"] })
    push({ type: "billing.url", id: "unsolicited", action: "checkout", url: stripe })
    const bad = client.send({ type: "billing.open", action: "checkout", plan: "max", interval: "month" }, "plan")
    push({ type: "billing.url", id: bad, action: "checkout", url: "https://checkout.stripe.com.example.com/" })
    expect(opens()).toHaveLength(0)
    expect(client.state.errors.plan).toBeTruthy()
    const good = client.send({ type: "billing.open", action: "checkout", plan: "remy", interval: "year" }, "plan")
    push({ type: "billing.url", id: good, action: "checkout", url: stripe })
    push({ type: "billing.url", id: good, action: "checkout", url: stripe })
    expect(opens()).toMatchObject([{ type: "open", target: stripe }])
  })

  it("drops paid limits and an old usage notice after the newer cancellation snapshot", () => {
    const { client, push } = harness()
    const usage = { plan: "standard", month: "2026-12", percent: 80 }
    const paid = { revision: 2, plan: "remy", interval: "year", state: "paid", cancel_at_period_end: true }
    push({ type: "features", types: ["usage.get", "billing.test"] })
    push({ type: "usage", usage, billing: paid, live: { seconds: 10, limit: 12_000 } })
    push({ type: "usage.notice", usage, resets_at: 1 })
    expect(client.state.usage?.plan).toBe("standard")
    expect(client.state.planEvent?.kind).toBe("notice")
    push({ type: "usage", usage: null, billing: { revision: 3, state: "free" } })
    push({ type: "usage", usage, billing: paid })
    push({ type: "usage.paused", usage, resets_at: 1 })
    expect(client.state.billing?.state).toBe("free")
    expect(client.state.usage).toBeNull()
    expect(client.state.planEvent).toBeNull()
  })

  it("lets the plan sheet retry a billing action lost during disconnect", () => {
    const { client, push, outbound } = harness()
    const url = "https://billing.stripe.com/p/session/fixture"
    const open = () => client.send({ type: "billing.open", action: "portal" }, "plan")
    push({ type: "connection", state: "online" })
    push({ type: "features", types: ["usage.get", "billing.test"] })
    const dropped = open()
    push({ type: "connection", state: "connecting" })
    expect(client.state.errors.plan).toContain("reconnects")
    push({ type: "connection", state: "online" })
    const retry = open()
    expect(client.state.errors.plan).toBeUndefined()
    push({ type: "billing.url", id: dropped, action: "portal", url })
    expect(outbound.filter((message) => message.type === "open")).toHaveLength(0)
    push({ type: "billing.url", id: retry, action: "portal", url })
    expect(outbound.filter((message) => message.type === "open")).toMatchObject([{ type: "open", target: url }])
  })
  it("a timed-out write says to check before trying again; a timed-out read says to try again", () => {
    const { client, push } = harness()
    push({ type: "connection", state: "online" })
    client.send({ type: "feed.act", item: "gmail:1", action: "archive" } as never, "act-1")
    client.send({ type: "weather.get" } as never, "weather")
    vi.advanceTimersByTime(15_000)
    expect(client.state.errors["act-1"]).toBe("Remy's servers didn't answer in time. Check whether it went through before trying again.")
    expect(client.state.errors.weather).toBe("Remy's servers didn't answer in time. Try again in a minute.")
  })
})
