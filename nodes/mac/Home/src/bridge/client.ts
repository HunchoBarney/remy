import { cachedWeather } from "@/lib/weather"
import { clock } from "@/lib/clock"
import { rsvpTarget } from "@/lib/invite"
import { replyOf } from "@/lib/reply"
import { toast } from "sonner"
import type { ReviewReply, GmailReview, FoundEvent, BotCommand, WaitingOn } from "./types"
import { ContactDirectory } from "./contacts"
import { EventEdits, type Said } from "./event-edits"
import { HeldDeletes } from "./held-deletes"
import { InviteAnswers, RSVP_WAIT_MS } from "./invites"
import { HomeReplies, keepReplies, typedReplies } from "./home-replies"
import { MailLoader } from "./mail-loader"
import { GridRead, keptParts } from "./grid-read"
import { isYear, YearRead } from "./year-read"
import { TodayRead } from "./today-read"
import { UnsentFiles } from "./unsent-files"
import { forgetWords, Words } from "./words"
import { PHONE_FEATURE, PhoneLine } from "./phone"
import { WHOOP_FEATURE, WhoopLink } from "./whoop"
import { active, appName, type Attempt } from "./connections"
import { clearSnapshot, homeKey, setHomeKey } from "./snapshot"
import type { Bridge, CalEvent, Did, FeedItem, Inbound, MailActionKind, MailRow, Outbound, Run, SignIn, SourceCheck } from "./types"
import {
  ClientSession,
  ANSWER_MS,
  CONNECT_ANSWER_MS,
  DRAFT_BATCH,
  EVENT_SEARCH_PREFIX,
  FEED_CHECK_PREFIX,
  FEED_DETAIL_PREFIX,
  HOME_SCOPED,
  MAIL_APPS,
  MAIL_SEARCH_PREFIX,
  SAVE_MS,
  SEND_UNCONFIRMED,
  SENT_WRITES,
  TASK_ASSIST_SUFFIX,
  YEAR_ANSWER_MS,
  appRequestId,
  clearedHomePatch,
  feedDetailTarget,
  initial,
  isHeldForStale,
  nextId,
  persistSnapshot,
  restoreSnapshotState,
  type RemyState,
  type Write,
} from "./client-state"
import { clearConnectionTracking, handleRemoveFailed, updateConnectAttempt } from "./client-connections"
import { applyTargetFailure, beginConnectionWait, dropActiveSnoozes, snoozeFeedItem, watchCalendar } from "./client-lifecycle"
import { routeInboundFrame } from "./client-receive"

export { DRAFT_BATCH, feedDetailTarget, type RemyState }

export class RemyClient {
  private readonly session = new ClientSession()
  readonly contacts = new ContactDirectory((message) => this.send(message))
  readonly mail = new MailLoader((message) => this.bridge.send(message), () => this.words)
  private replies = new HomeReplies({ mail: this.mail, state: () => this.state, set: (patch) => this.set(patch), busy: (id) => this.session.sending.has(id) || this.session.sentReplies.has(id) })
  readonly phone = new PhoneLine((message) => this.send(message), () => this.key)
  readonly whoop = new WhoopLink((message) => this.bridge.send(message))
  readonly edits = new EventEdits(this, (patch) => this.set(patch), (said) => this.keepEvents(said, false), (event) => {
    const id = this.send({ type: "calendar.update", event }, "calendar-edit")
    return this.session.pending.has(id) ? id : undefined
  })
  readonly invites = new InviteAnswers({
    state: () => this.state,
    set: (patch) => this.set(patch),
    reading: () => [...this.session.pending.values()],
    stopReading: () => this.cancelReads("event-again"),
    find: (query) => this.send({ type: "calendar.find", id: EVENT_SEARCH_PREFIX + nextId(), query }, "event-again"),
    write: (message) => this.write(message, rsvpTarget(message.event), "event.answered", RSVP_WAIT_MS),
    settle: (write, message) => this.session.writes.get(write)?.(message),
    refreshCalendar: () => this.refreshCalendar(),
    searchEvents: (query) => this.searchEvents(query),
    keep: (said, again) => this.keepEvents(said, again),
  })
  readonly deletes = new HeldDeletes(this, (patch) => this.set(patch), (left) => this.keepEvents(left, false))
  readonly grid = new GridRead({
    state: () => this.state,
    set: (patch) => this.set(patch),
    send: (message) => this.send({ ...message, id: "grid-" + nextId() }, "load-grid"),
    reading: (id) => id ? this.session.pending.get(id) === "load-grid" : [...this.session.pending.values()].some((target) => target === "load-grid" || (target === "load-calendar" && this.session.todayRead?.quiet)),
    answered: (id) => this.session.pending.delete(id),
    stopReading: () => this.cancelReads("load-grid"),
    fail: (error) => this.fail("load-grid", error),
    today: () => this.session.todayRead,
    readingToday: () => !!this.session.todayRead && this.session.pending.get(this.session.todayRead.id) === "load-calendar",
    checkToday: (quiet) => {
      const { from, to } = this.state.calendar!
      this.loadCalendar(from, to, true, false, quiet && "now")
      this.session.todayRead!.byGrid = true
    },
  })
  private readonly year = new YearRead({
    state: () => this.state,
    set: (patch) => this.set(patch),
    send: (message) => this.send({ ...message, id: "year-" + nextId() }, "load-year"),
    answered: (id) => this.session.pending.delete(id),
    stopReading: () => { this.cancelReads("load-year"); this.clearError("load-year") },
    fail: (error) => this.fail("load-year", error),
  })
  state: RemyState = initial
  private listeners = new Set<() => void>()
  private key = homeKey()
  words = new Words(this.key)
  files = new UnsentFiles(this.key)
  private composerDraftRevision = Symbol()
  private draftCard?: string

  constructor(private bridge: Bridge) {
    const restored = restoreSnapshotState(this.key, this.session.freshAt)
    if (restored.taskParts) this.session.taskParts = restored.taskParts
    if (restored.calParts) {
      this.session.calParts = restored.calParts
      for (const part of ["mac", "brain"] as const) {
        if (restored.calParts[part]) this.session.calendarAt[part] = restored.patch.stale?.calendar
      }
    }
    this.state = { ...initial, appOnly: globalThis.window?.remyAppOnly === true, weather: cachedWeather(), ...restored.patch, ...this.typed() }
    this.files.begin(this.added())
    if (this.key) {
      try {
        const ids = JSON.parse(localStorage.getItem(`remy.hidden.${this.key}`) ?? "[]")
        if (Array.isArray(ids)) this.state.hiddenNotices = ids.filter(id => typeof id === "string")
        this.session.spendingSeen = localStorage.getItem(`remy.spending.${this.key}`)
      } catch { /* storage unavailable */ }
    }
  }

  private readonly host = {
    client: this,
    session: this.session,
    year: this.year,
    attemptFor: this.attemptFor.bind(this),
    cancelReads: this.cancelReads.bind(this),
    cancelSignIns: this.cancelSignIns.bind(this),
    clearTvRequest: this.clearTvRequest.bind(this),
    fail: this.fail.bind(this),
    feedWithReceipts: this.feedWithReceipts.bind(this),
    forgetSaved: this.forgetSaved.bind(this),
    heldForStale: this.heldForStale.bind(this),
    holdMailUpdates: this.holdMailUpdates.bind(this),
    keepHidden: this.keepHidden.bind(this),
    loadPhone: this.loadPhone.bind(this),
    loadWhoop: this.loadWhoop.bind(this),
    noteMailboxes: this.noteMailboxes.bind(this),
    release: this.release.bind(this),
    retireAttempt: this.retireAttempt.bind(this),
    retireGmailUnlink: this.retireGmailUnlink.bind(this),
    save: this.save.bind(this),
    scanAgain: this.scanAgain.bind(this),
    set: this.set.bind(this),
    settleLateAdd: this.settleLateAdd.bind(this),
    signInEnded: this.signInEnded.bind(this),
    typed: this.typed.bind(this),
    waiting: this.waiting.bind(this),
    withReviewReceipt: this.withReviewReceipt.bind(this),
  }

  private added() { return this.words.all<{ files?: { id: string }[] }>("ask:").flatMap(([, { files = [] }]) => files.map(({ id }) => id)) }
  private typed() { return { ...typedReplies(this.words), composerDraft: this.words.get<string>("chat") ?? "" } }

  private save() {
    const s = this.state
    if (!this.key) return
    const now = [s.feed, s.mail, s.partial, s.checks, s.suggestions, s.tasks, s.calendar, s.apps, s.devices]
    if (now.every((value, i) => value === this.session.saved[i])) return
    this.session.saved = now
    persistSnapshot(this.key, s, this.session.freshAt, this.session.taskParts, this.session.calParts)
  }

  private heldForStale(message: Write) {
    const held = isHeldForStale(message, this.state, this.session.taskParts, this.session.calParts)
    if (held) this.sayHeld()
    return held
  }

  sayHeld() {
    toast(this.state.connection === "offline" ? "This is from before Remy lost its connection. Try again once it's back." : "Remy is still refreshing this. Try again in a moment.", { id: "stale-held" })
  }

  private forgetSaved() {
    this.words = forgetWords(this.words)
    this.files = this.files.forget()
    this.cancelSignIns()
    this.holdMailUpdates()
    this.session.gmailUnlink = undefined
    this.session.appRemovals.clear()
    this.session.refreshOnSignIn = true
    this.grid.forget()
    this.year.forget()
    this.session.todayRead = undefined
    this.resetConnections()
    this.contacts.clear(true)
    this.mail.clear()
    this.phone.clear()
    this.whoop.clear()
    this.session.mailboxes.clear()
    this.session.lost.clear()
    this.session.known.clear()
    this.session.waitingRevision = -1
    this.cancelReads("load-feed")
    this.set({ bots: undefined, waitingOn: undefined, featuresCurrent: false })
    this.key = null
    setHomeKey(null)
    clearSnapshot()
    clearTimeout(this.session.saveTimer)
    this.session.saveTimer = undefined
    clearTimeout(this.session.feedTimer)
    clearTimeout(this.session.calendarTimer)
    this.session.calendarAt = {}
    this.session.freshAt = {}
    this.session.waitingForMac.clear()
    this.session.taskParts = {}
    this.session.calParts = {}
    this.cancelReads("load-devices", "device-link")
    this.session.linking = undefined
    this.session.historyUpdates = undefined
    this.session.deletedTurns.clear()
    this.session.search = undefined
    this.beginComposerDraftEdit()
    this.session.travelAsked.clear()
    for (const { id } of this.state.confirms) this.session.retiredConfirms.add(id)
    for (const { id } of this.state.runs) this.session.retiredRuns.add(id)
    this.session.reviewRequests.clear()
    this.session.reviewReceipts.clear()
    this.session.reviewed.clear()
    this.session.macReads = {}
    this.session.requested.clear()
    this.invites.clear()
    this.edits.forget()
    this.cancelReads("load-memory", "memory-search", "mail-search", "event-search", "event-again", "load-apps", "load-feed", "load-tasks", "load-calendar", "load-suggestions", "load-did", "earlier-did")
    for (const [id, target] of this.session.pending) {
      const confirmation = target === `confirm-${id}`
      if (confirmation) this.session.retiredConfirms.add(id)
      if (id.startsWith("home-") || this.session.feedWrites.has(id) || target.startsWith(FEED_DETAIL_PREFIX) || confirmation) {
        this.session.pending.delete(id)
        this.release(target)
      }
    }
    this.session.feedDetailPreviews.clear()
    this.dropSnoozes()
    this.session.onFreshFeed.splice(0).forEach((run) => run(false))
    this.session.sending.clear()
    this.session.sentReplies.clear()
    this.session.unsureReplies.clear()
    this.set(clearedHomePatch(this.state))
    for (const [id, finish] of this.session.writes) if (id.startsWith("write-home-") || id.startsWith("card-home-")) finish()
    this.session.feedWrites.clear()
    this.session.feedActs.clear()
    this.session.lateAdds.clear()
  }

  start() {
    this.cancelSignIns()
    this.session.unsubscribe()
    this.session.unsubscribe = this.bridge.subscribe((message) => this.receive(message))
    this.session.awaitingHello = true
    watchCalendar(this.host)
    if (this.state.connection === "connecting") this.waitForConnection()
    this.send({ type: "hello" })
  }

  private waitForConnection() { beginConnectionWait(this.host) }

  reconnect() {
    this.set({ retryAt: Date.now() })
    this.send({ type: "reconnect" })
  }

  linkDevice() {
    if (this.state.connection !== "online" || !this.state.features.includes("devices.link")) return
    if (this.session.linking && this.session.pending.has(this.session.linking)) return
    this.set({ deviceCode: null })
    this.session.linking = "device-link-" + nextId()
    this.send({ type: "devices.link", id: this.session.linking }, "device-link")
  }

  loadDevices() {
    this.cancelReads("load-devices")
    if (this.state.devices && this.state.stale.devices === undefined) this.set({ stale: { ...this.state.stale, devices: this.session.freshAt.devices ?? Date.now() } })
    this.send({ type: "devices.list", id: "devices-list-" + nextId() }, "load-devices")
  }

  refreshFeed(replace = false, retry = false) {
    if (replace) this.cancelReads("load-feed")
    if (this.state.connection !== "online" || [...this.session.pending.values()].includes("load-feed")) return
    this.contacts.beginFeed()
    this.send({ type: "feed.get", id: "feed-load-" + nextId(), contacts: true, mail: true, ...(retry ? { retry: true } : {}) }, "load-feed")
  }

  checkMail() {
    const { connection, paused, apps } = this.state
    if (connection !== "online" || paused || !apps.some((app) => MAIL_APPS.has(app.slug) && app.status === "connected")) return
    this.send({ type: "feed.get", id: FEED_CHECK_PREFIX + nextId(), check: true, contacts: true, mail: true })
  }

  refreshSuggestions() {
    this.cancelReads("load-suggestions")
    this.send({ type: "suggestions.get", id: "suggestions-load-" + nextId(), shape: 2 }, "load-suggestions")
  }

  searchMail(query: string) {
    const q = query.trim()
    this.cancelReads("mail-search")
    const { connection, features, apps } = this.state
    if (!q || connection !== "online" || !features.includes("feed.find") || !apps.some((app) => app.slug === "gmail" && app.status === "connected")) {
      if (this.state.mailSearch) this.set({ mailSearch: null })
      return
    }
    this.set({ mailSearch: { query: q, rows: null } })
    this.send({ type: "feed.find", id: MAIL_SEARCH_PREFIX + nextId(), query: q }, "mail-search")
  }

  keepFound(row: MailRow) {
    this.set({ foundMail: [row, ...this.state.foundMail.filter(({ id }) => id !== row.id)].slice(0, 20) })
  }

  searchEvents(query: string) {
    const q = query.trim()
    this.cancelReads("event-search")
    const { connection, features } = this.state
    if (!q || connection !== "online" || !features.includes("calendar.find")) {
      if (this.state.eventSearch) this.set({ eventSearch: null })
      return this.invites.readAgain()
    }
    this.cancelReads("event-again")
    this.set({ eventSearch: { query: q, rows: null } })
    this.send({ type: "calendar.find", id: EVENT_SEARCH_PREFIX + nextId(), query: q }, "event-search")
  }

  keepEvent(row: FoundEvent) {
    this.set({ foundEvents: [row, ...this.state.foundEvents.filter(({ id }) => id !== row.id)].slice(0, 20) })
  }

  loadFeedDetail(itemId: string, again = false) {
    const target = feedDetailTarget(itemId)
    const { feed, mail, foundMail } = this.state
    const item = [feed, mail ?? [], foundMail].flat().find((row) => row.id === itemId)
    if (!item || (item.thread && !again) || this.state.unavailableFeedDetails[itemId] || [...this.session.pending.values()].includes(target)) return
    const id = FEED_DETAIL_PREFIX + nextId()
    if (item.app === "gmail") this.session.feedDetailPreviews.set(id, item)
    this.send({ type: "feed.detail", id, item: itemId, ...(this.state.newerMail[itemId]?.messages.length && { fresh: true as const }) }, target)
  }

  loadHistory() {
    this.cancelReads("load-history", "load-earlier")
    this.session.historyUpdates = new Set()
    if (this.state.loadingHistory) this.set({ loadingHistory: false })
    this.send({ type: "history.get", limit: 20 }, "load-history")
  }

  private loadWhoop() {
    if (this.state.connection === "online" && this.state.features.includes(WHOOP_FEATURE)) this.whoop.load()
  }

  private loadPhone() {
    if (this.state.connection === "online" && this.state.features.includes(PHONE_FEATURE)) this.phone.load()
  }

  loadMemory() {
    this.cancelReads("load-memory")
    this.send({ type: "memory.list", id: "memory-load-" + nextId() }, "load-memory")
  }

  connectApp(slug: string, add?: true) {
    if (["opening", "browser"].includes(this.state.connectingApps[slug]?.phase ?? "")) return
    this.send({ type: "apps.connect", slug, ...(add && { add }) }, "connect-" + slug)
  }

  private signInEnded({ slug, result, account, key }: SignIn) {
    if (!this.state.features.includes("core.v1")) return
    toast(result === "repeat" ? `${account} is already connected. Nothing changed.` : `Couldn’t sign in to ${appName(this.state, slug)}. Nothing changed.`)
    if (!key || this.state.connectingApps[slug]?.key === key) this.attempt(slug)
  }

  private attemptFor(id: string) { return Object.entries(this.state.connectingApps).find(([, attempt]) => attempt.id === id)?.[0] }
  private retireAttempt(id: string) { const slug = this.attemptFor(id); if (slug) this.attempt(slug) }
  private cancelSignIns(slug?: string) {
    for (const [app, attempt] of Object.entries(this.state.connectingApps)) {
      if ((slug === undefined || slug === app) && attempt.phase === "opening") this.attempt(app)
    }
  }

  loadApps() {
    this.cancelReads("load-apps")
    if (this.session.freshAt.apps !== undefined) this.set({ stale: { ...this.state.stale, apps: this.session.freshAt.apps } })
    if (this.state.connection !== "online") return
    this.send({ type: "apps.list", id: `apps-load-${this.session.inventoryScope}-${nextId()}`, removal_history: true }, "load-apps")
  }

  sawSpending(key: string) {
    this.session.spendingSeen = key
    if (this.state.planEvent?.kind === "spending") this.set({ planEvent: null })
    if (!this.key) return
    try { localStorage.setItem(`remy.spending.${this.key}`, key) } catch { /* storage unavailable */ }
  }

  hideNotice(id: string) { this.keepHidden([...new Set([...this.state.hiddenNotices, id])]) }

  private keepHidden(ids: string[]) {
    this.set({ hiddenNotices: ids })
    if (!this.key) return
    try { localStorage.setItem(`remy.hidden.${this.key}`, JSON.stringify(ids.filter(id => id === "calendar-offer" || /^[a-f0-9]{64}$/.test(id)))) } catch { /* storage unavailable */ }
  }

  private resetConnections() { clearConnectionTracking(this.host) }
  private attempt(slug: string, next?: Attempt) { updateConnectAttempt(this.host, slug, next) }
  cancelCheck(slug: string) { this.attempt(slug) }
  checkConnections() {
    if (this.state.connection !== "online" || [...this.session.pending.values()].includes("load-apps")) return
    if (Object.values(this.state.connectingApps).some(a => a.phase === "browser" || a.phase === "unverified")) this.loadApps()
  }

  removeAccount(slug: string, key: string) {
    const s = this.state
    if (s.connection !== "online" || s.stale.apps !== undefined || s.removing.length ||
      !s.apps.find(a => a.slug === slug)?.accounts?.some(a => a.key === key && !a.removal)) return
    const id = "remove-" + nextId()
    this.session.removals.set(id, { slug, key })
    this.set({ removing: [key] })
    this.send({ type: "apps.remove", slug, key, id }, `remove-${key}`)
  }

  private removeFailed(id: string, reason?: string, timedOut = false) { handleRemoveFailed(this.host, id, reason, timedOut) }

  refreshTasks() {
    this.cancelReads("load-tasks")
    this.send({ type: "tasks.get", id: "tasks-load-" + nextId() }, "load-tasks")
  }

  refreshCalendar(retry = false, changed = true) {
    const disagree = this.state.calendar?.conflicting === true
    const today = new Date(clock()).setHours(0, 0, 0, 0)
    this.loadCalendar(today, new Date(today).setHours(72), true, retry)
    const grid = this.state.calendarGrid
    if (changed) this.grid.changed()
    if (grid) this.browseCalendar(grid.from, grid.to, true, disagree)
    const year = this.state.calendarYear
    if (year) this.year.open(year.from, year.to, true, retry)
  }

  private cancelReads(...targets: string[]) {
    for (const [id, target] of this.session.pending) {
      if (!targets.includes(target)) continue
      this.session.pending.delete(id)
      this.session.requested.delete(id)
    }
  }

  private holdMailUpdates() {
    this.session.updatesBlocked = true
    this.session.updateInventory = undefined
    this.session.priorUpdateRequests = new Set([...this.session.pending.keys(), ...this.session.writes.keys()])
  }

  private retireGmailUnlink(id: string) {
    if (id !== this.session.gmailUnlink) return
    this.session.gmailUnlink = undefined
    if (this.state.connection === "online") this.loadApps()
  }

  dispose() {
    this.cancelSignIns()
    this.dropSnoozes()
    clearTimeout(this.session.connectTimer)
    this.contacts.clear()
    this.mail.clear()
    this.mail.dispose()
    this.phone.clear()
    this.whoop.clear()
    this.session.unsubscribe()
    clearTimeout(this.session.connectionTimer)
    clearTimeout(this.session.calendarTimer)
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get shown() { return this.deletes.shown(this.edits.shown(this.state)) }

  private keepEvents(said: Said, again: boolean) {
    this.session.calParts = keptParts(this.session.calParts, said, this.state.calendar)
    this.grid.keep(said)
    this.year.keep(said)
    this.contacts.answered(said, again)
  }

  private set(patch: Partial<RemyState>) {
    const was = this.state
    this.state = { ...was, ...patch }
    keepReplies(this.words, was, this.state)
    if (patch.connection || patch.features || patch.featuresCurrent !== undefined || patch.apps || was.stale.apps !== this.state.stale.apps || patch.settings || patch.feed || patch.mail || patch.foundMail || patch.loaded?.feed !== undefined) this.mail.sync(this.state)
    this.replies.follow()
    this.listeners.forEach((listener) => listener())
    this.session.saveTimer ??= setTimeout(() => { this.session.saveTimer = undefined; this.save() }, SAVE_MS)
  }

  async bots(command?: BotCommand) {
    if (this.state.connection !== "online" || !this.state.features.includes("bots.v1") || (command && command.op !== "stop" && this.state.paused)) return
    const generation = this.state.homeGeneration
    const target = !command ? "bots-load" : command.op === "run" ? `bot-run-${command.bot}` : command.op === "stop" ? `bot-stop-${command.run}` : "bots-change"
    if (this.state.writing[target]) return
    const reply = await this.write(command ? { type: "bots.change", command } : { type: "bots.get" }, target, "bots")
    const missed = !command && this.session.botsMissed > (reply?.revision ?? -1)
    if (!command) this.session.botsMissed = -1
    if (generation !== this.state.homeGeneration) return
    if (missed || (!reply && command)) void this.bots()
    if (!reply || reply.revision < (this.state.bots?.revision ?? -1)) return
    if (command?.op === "tracking" && reply.tracking) this.refreshFeed()
    return reply
  }

  private waiting(waitingOn?: WaitingOn[], revision?: number) {
    if (!waitingOn || revision === undefined || revision < this.session.waitingRevision) return {}
    this.session.waitingRevision = revision
    return { waitingOn: waitingOn.filter(row => !row.item || this.contacts.mailVisible(row.item)) }
  }

  private noteMailboxes(items: FeedItem[]) {
    for (const item of items) {
      const scope = item.connection_key ? /^(gmail|outlook):([a-f0-9]{64}):/.exec(item.id) : null
      if (scope) this.session.mailboxes.set(item.connection_key!, { slug: scope[1], mailKey: scope[2] })
    }
  }

  write<T extends Inbound["type"]>(message: Write, target: string, reply: T, timeout = ANSWER_MS): Promise<Extract<Inbound, { type: T }> | undefined> {
    if (this.state.writing[target]) return Promise.resolve(undefined)
    if (message.type === "feed.draft" && !message.explicit && this.state.stale.feed !== undefined) {
      return new Promise((resolve) => this.session.onFreshFeed.push((fresh) => {
        if (!fresh) return resolve(undefined)
        const items = message.items.filter((item) => this.state.feed.some((f) => f.id === item))
        resolve(items.length ? this.write({ ...message, items }, target, reply, timeout) : undefined)
      }))
    }
    if (this.heldForStale(message)) return Promise.resolve(undefined)
    const scoped = HOME_SCOPED.test(message.type)
    const generation = this.state.homeGeneration
    const id = "write-" + (scoped ? `home-${generation}-` : "") + nextId() + (message.type === "calendar.create" ? "-calendar" : "")
    return new Promise((resolve) => {
      const finish = (response?: Inbound) => {
        if (response?.type === "run" && response.state === "failed" && message.type === "request") {
          response = { type: "error", id, error: "Remy didn't accept the request. Your draft is still here." }
        }
        if (message.type === "calendar.create" && response?.type === "calendar" && reply === "ok") {
          response = { type: "ok", id, made: response.made }
        }
        if (message.type === "calendar.create" && message.recheck && response?.type === "ok" && response.made?.request !== id) {
          response = { type: "ok", id }
        }
        if (response && response.type !== "error" && response.type !== reply) return
        if (response?.type === "memory" && message.type === "memory.forget" && typeof response.forgotten !== "number") return
        if (response?.type === "memory" && message.type === "memory.remember" && !response.remembered) return
        if (response?.type === "run.reviewed" && (message.type !== "run.review" || response.run !== message.run)) return
        clearTimeout(timer)
        this.session.writes.delete(id)
        if (response) this.session.requested.delete(id)
        if (scoped && generation !== this.state.homeGeneration) {
          this.release(target)
          return resolve(undefined)
        }
        if (response?.type === "error") this.session.reviewRequests.delete(id)
        const timedOutSend = !response && (message.type === "feed.send" || message.type === "feed.submit")
        if (response) this.session.feedWrites.delete(id)
        if (timedOutSend) for (const { item } of message.replies) if (!this.session.sentReplies.has(item)) this.session.unsureReplies.add(item)
        const error = response?.type === "error" ? response.error : !response ? timedOutSend
          ? SEND_UNCONFIRMED
          : message.type === "calendar.create" ? "Not confirmed. Check your calendar before trying again."
          : "Remy's servers didn't confirm the change in time. Check it went through before trying again." : undefined
        this.set({
          writing: { ...this.state.writing, [target]: false },
          ...(timedOutSend ? { feed: this.feedWithReceipts(this.state.feed) } : {}),
          ...(error ? { errors: { ...this.state.errors, [target]: error } } : {}),
        })
        resolve(response?.type === reply ? response as Extract<Inbound, { type: T }> : undefined)
      }
      const timer = setTimeout(() => finish(), timeout)
      this.session.writes.set(id, finish)
      if (message.type === "event.rsvp") this.invites.sentAs(message.event, id)
      if (message.type === "bots.get") this.session.dropBotsRead = () => {
        if (this.session.writes.get(id) !== finish) return
        clearTimeout(timer)
        this.session.writes.delete(id)
        this.session.requested.delete(id)
        this.release(target)
        resolve(undefined)
      }
      if (message.type === "run.review" && message.receipt) this.session.reviewRequests.set(id, message.run)
      const { [target]: _cleared, ...errors } = this.state.errors
      this.set({ writing: { ...this.state.writing, [target]: true }, errors })
      this.send({ ...message, id })
    })
  }

  cardWrite(message: Extract<Write, { type: "calendar.create" | "tasks.create" | "undo" | "activity.undo" | "feed.review" }>, timeout = ANSWER_MS): Promise<Inbound | undefined> {
    const id = `card-home-${this.state.homeGeneration}-${nextId()}`
    return new Promise((resolve) => {
      const finish = (response?: Inbound) => {
        clearTimeout(timer)
        this.session.writes.delete(id)
        this.session.requested.delete(id)
        resolve(response)
      }
      const timer = setTimeout(() => finish(), timeout)
      this.session.writes.set(id, finish)
      this.send({ ...message, id })
    })
  }

  acceptMailAction(suggestion: string, mail_action: MailActionKind) {
    return this.write({ type: "suggestion.act", suggestion, action: "accept", mail_action }, `suggestion-${suggestion}`, "suggestions", 120_000)
  }

  private canReviewGmail() {
    return this.state.featuresCurrent && this.state.features.includes("gmail.review.v1")
  }

  async reviewReply(reply: ReviewReply): Promise<GmailReview> {
    if (!this.canReviewGmail()) throw new Error("Reconnect or update Remy to send Gmail replies.")
    if (this.state.connection !== "online") throw new Error("Reconnect to review this reply.")
    const result = await this.cardWrite({ type: "feed.review", reply }, 45_000)
    if (result?.type !== "feed.review") throw new Error(result?.type === "error" ? result.error : "Couldn’t check this conversation.")
    return result.review
  }

  async sendReplies(replies: ReviewReply[], target: string, approvals?: GmailReview[]) {
    const gmail = (reply: ReviewReply) => reply.item.startsWith("gmail:") || [this.state.feed, this.state.mail ?? [], this.state.foundMail].flat().some((i) => i.id === reply.item && i.app === "gmail")
    const required = replies.filter(gmail).length
    if (required && !this.canReviewGmail()) return this.fail(target, "Update Remy to send Gmail replies.")
    if (required && approvals?.length !== required) return this.fail(target, "Review the conversation before sending.")
    if (this.state.writing[target]) return
    if (replies.some((reply) => this.session.sentReplies.has(reply.item))) return this.fail(target, "A reply was already sent.")
    if (replies.some((reply) => this.session.sending.has(reply.item))) return this.fail(target, "A reply is already being sent.")
    const generation = this.state.homeGeneration
    const done = () => replies.forEach(({ item }) => this.session.sending.delete(item))
    const cards = [this.state.feed, this.state.mail ?? [], this.state.foundMail].flat()
    const seen = new Map<string, string[]>()
    for (const { item } of replies) {
      this.session.sending.add(item)
      if (cards.find(({ id }) => id === item)?.app === "gmail") seen.set(item, [...this.state.newerMail[item]?.seen ?? []])
    }
    const pressing = this.replies.press(replies)
    const pressed = pressing instanceof Promise ? await pressing : pressing
    if (generation !== this.state.homeGeneration) return
    if (!pressed) return done(), this.replies.follow(), this.fail(target, "Your reply changed in Mail. Check it, then send.")
    let i = 0
    const shown = pressed.map((reply) => gmail(reply) ? { ...reply, seen: seen.get(reply.item) ?? [], ticket: approvals?.[i++]?.ticket } : reply)
    if (i !== required || required && (!this.canReviewGmail() || this.state.connection !== "online")) {
      done()
      this.replies.settled(pressed, new Set(), this.session.unsureReplies)
      return this.fail(target, "Review the conversation again before sending.")
    }
    const result = await this.write({ type: required ? "feed.submit" : "feed.send", replies: shown }, target, "feed", 60_000 * replies.length + 15_000)
    if (generation !== this.state.homeGeneration) return
    done()
    const sent = new Set(result?.sent ?? [])
    this.replies.settled(pressed, sent, this.session.unsureReplies)
    if (!result) return
    const confirmed = replies.filter((reply) => sent.has(reply.item)).length
    if (confirmed) toast.success(confirmed === 1 ? "Sent 1 reply" : `Sent ${confirmed} replies`)
    if (confirmed !== replies.length) this.fail(target, result.failed?.[0]?.error ?? SEND_UNCONFIRMED)
    return result
  }

  setReplyDraft(id: string, text: string) {
    if (this.session.sending.has(id) || this.session.sentReplies.has(id)) return
    const { feed, mail, foundMail, replyEdits, replyBases } = this.state
    const item = [feed, mail ?? [], foundMail].flat().find((row) => row.id === id)
    const base = this.replies.type(item, text, item ? replyOf(item, this.state).base : {}) ?? (item && replyEdits[id] === undefined ? replyOf(item, this.state).base : replyBases[id])
    if (base !== true) this.set({ replyEdits: { ...replyEdits, [id]: text }, ...(base && { replyBases: { ...replyBases, [id]: base } }) })
    if (item?.app === "gmail" && replyEdits[id] === undefined && this.state.features.includes("feed.detail")) this.loadFeedDetail(id)
  }

  settleReply(item: FeedItem, keep: boolean) {
    if (this.session.sending.has(item.id) || this.replies.settle(item, keep)) return
    const { [item.id]: _edit, ...replyEdits } = this.state.replyEdits
    const { [item.id]: _base, ...replyBases } = this.state.replyBases
    if (!keep) this.set({ replyEdits, replyBases })
    else if (item.saved_reply) this.set({ replyBases: { ...replyBases, [item.id]: this.replies.defer(item, { over: item.saved_reply.version, kept: true }) } })
  }

  private feedWithReceipts(items: FeedItem[]) {
    return items.filter((item) => !this.session.sentReplies.has(item.id)).map((item) => this.session.unsureReplies.has(item.id) ? { ...item, maybe_sent: true as const } : item)
  }

  finishReview(run: string) {
    this.session.reviewed.add(run)
    for (const [id, pendingRun] of this.session.reviewRequests) if (pendingRun === run) this.session.reviewRequests.delete(id)
    this.session.reviewReceipts.delete(run)
    const { [`review-${run}`]: _cleared, ...errors } = this.state.errors
    this.set({ runs: this.state.runs.map((row) => row.id === run ? this.withReviewReceipt(row) : row), errors })
  }

  private settleLateAdd(id: string) {
    if (!this.session.lateAdds.delete(id)) return
    const { "tasks-add": _timedOut, ...errors } = this.state.errors
    this.set({ errors, sent: { ...this.state.sent, "tasks-add": Date.now() } })
  }

  private withReviewReceipt(run: Run): Run {
    if (this.session.reviewed.has(run.id)) return { ...run, changes: [] }
    const receipt = this.session.reviewReceipts.get(run.id)
    if (!receipt) return run
    const { remaining, retryable } = receipt
    return { ...run, undoRetryable: retryable, changes: remaining ? run.changes?.filter((change) => !change.activity || remaining.has(change.activity)) : run.changes }
  }

  send(message: Write, target?: string) {
    const request = message.type === "apps.connect" ? "apps-connect-" + appRequestId() : nextId()
    const assist = target && (message.type === "task.errand" || message.type === "task.help")
    const id = message.id ?? (HOME_SCOPED.test(message.type) ? `home-${this.state.homeGeneration}-${request}${assist ? TASK_ASSIST_SUFFIX : ""}` : request)
    if (message.type === "feed.review.cancel" && !this.canReviewGmail()) return id
    if (this.heldForStale(message)) return id
    if (message.type === "apps.connect") {
      target ??= "connect-" + message.slug
      if (this.state.connection !== "online") {
        this.fail(target, "Can't reach Remy's servers. It retries on its own; try again once it's back.")
        return id
      }
      const startedEmpty = this.state.loaded.apps && this.state.stale.apps === undefined && !active(this.state.apps.find(a => a.slug === message.slug)).length
      this.attempt(message.slug, { phase: "opening", id, startedEmpty, at: Date.now(), add: message.add })
    }
    if (message.type === "apps.disconnect" || message.type === "apps.remove") this.session.appRemovals.add(id)
    if (message.type === "account.sign_out" || ((message.type === "apps.disconnect" || message.type === "apps.remove") && message.slug === "gmail")) {
      if (message.type !== "account.sign_out") this.session.gmailUnlink = id
      this.holdMailUpdates()
      this.set({ updates: [] })
    }
    if (message.type === "open") target ??= "open"
    if (target) {
      if (message.type === "task.errand") {
        for (const [pending, reading] of this.session.pending) {
          if (reading !== target) continue
          if (this.state.errors[target]) {
            this.clearError(target)
            this.waitForTaskErrand(pending, target)
          }
          return pending
        }
      }
      if (assist) this.cancelReads(target)
      this.session.pending.set(id, target)
      if (target === "tasks-add") this.session.lateAdds.clear()
      if (message.type === "billing.open") this.session.billingPending.set(id, message.action)
      if (target !== "load-feed" && target !== "load-calendar") this.clearError(target)
      if (message.type === "task.errand") this.waitForTaskErrand(id, target)
      else if (target !== "composer") {
        setTimeout(() => {
          this.retireGmailUnlink(id)
          this.session.appRemovals.delete(id)
          this.session.billingPending.delete(id)
          this.session.feedDetailPreviews.delete(id)
          if (target.startsWith("load-")) this.session.requested.delete(id)
          if (!this.session.pending.delete(id)) return
          if (target === "tasks-add") this.session.lateAdds.add(id)
          this.release(target)
          if (target === "tv-control") return this.fail(target, "This Mac didn’t confirm the change. Check TV settings before trying again.")
          if (message.type === "apps.remove") return this.removeFailed(id, undefined, true)
          this.retireAttempt(id)
          if (target === "open") return
          if (target.startsWith("task-complete-")) return void toast.error("Couldn't confirm the task change.")
          if (message.type === "apps.connect" && this.state.connection === "online") return this.fail(target, "The sign-in page didn't open in time. Try again in a minute.")
          const next = SENT_WRITES.has(message.type) ? "Check whether it went through before trying again." : "Try again in a minute."
          this.fail(target, this.state.connection !== "online" && !this.state.paused ? "Can't reach Remy's servers. It retries on its own; try again once it's back." : `Remy's servers didn't answer in time. ${next}`)
        }, message.type === "apps.connect" ? CONNECT_ANSWER_MS : target === "load-year" ? YEAR_ANSWER_MS : ANSWER_MS)
      }
    }
    if ((target || this.session.writes.has(id)) &&
        (message.type === "feed.act" || message.type === "feed.send" || message.type === "feed.submit" || message.type === "feed.draft" || message.type === "feed.unmute")) {
      this.session.feedWrites.add(id)
      if (message.type === "feed.act") this.session.feedActs.set(id, message.item)
    }
    if (/^(calendar\.(create|update)|event\.save)$/.test(message.type)) this.grid.changed()
    if ((target || this.session.writes.has(id)) && /^(apps|feed|calendar|tasks|suggestions?|event)\./.test(message.type)) {
      const order = ++this.session.listOrder
      this.session.requested.set(id, order)
      if (target === "load-calendar") this.session.macReads.calendar = { id, order }
      if (target === "load-tasks") this.session.macReads.tasks = { id, order }
    }
    this.bridge.send({ ...message, id } as Outbound)
    return id
  }

  clearError(target: string) {
    const { [target]: _cleared, ...errors } = this.state.errors
    this.set({ errors })
  }

  private fail(target: string, error: string, checks?: SourceCheck[]) { applyTargetFailure(this.host, target, error, checks) }

  ask(text: string) { this.send({ type: "request", text, via: "typed" }, "composer") }
  private onlyCard() { return this.state.confirms.length === 1 ? this.state.confirms[0].id : undefined }
  beginComposerDraftEdit() { this.composerDraftRevision = Symbol() }

  setComposerDraft(composerDraft: string) {
    this.beginComposerDraftEdit()
    if (!this.state.composerDraft) this.draftCard = this.onlyCard()
    this.words.set("chat", composerDraft || undefined)
    this.set({ composerDraft })
  }

  async submitDraft(prompt?: string) {
    const revision = prompt === undefined ? this.composerDraftRevision : undefined
    const text = (prompt ?? this.state.composerDraft).trim()
    if (!text) return
    if (/^(?:find|search|show|where|what|look up|open)\b/i.test(text) && !/\bnotes?\s+app\b/i.test(text) &&
        (/\b(?:my|the|that|saved|in) notes?\b/i.test(text) || (/\bsaved\b/i.test(text) && /\blinks?\b/i.test(text)))) {
      const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
      const query = words.filter(w => !/^(?:find|for|search|show|please|where|what|look|up|open|my|i|is|was|did|that|this|the|a|me|saved|in|with|about|from|on|of|notes?|links?)$/.test(w)).join(" ")
      if (!window.dispatchEvent(new CustomEvent("remy:find-note", { detail: query, cancelable: true }))) {
        if (revision === this.composerDraftRevision) this.setComposerDraft("")
        return
      }
    }
    const card = prompt === undefined && this.draftCard === this.onlyCard() ? this.draftCard : undefined
    const result = await this.write({ type: "request", text, via: "typed", receipt: true, ...(card ? { card } : {}) }, "composer-request", "ok")
    if (result && revision === this.composerDraftRevision) this.setComposerDraft("")
  }

  searchMemory(query: string) {
    const q = query.trim()
    this.cancelReads("memory-search")
    if (!q) {
      this.session.search = undefined
      return this.set({ memorySearch: null })
    }
    const id = "memory-search-" + nextId()
    this.session.search = { id, query: q }
    this.send({ type: "memory.list", id, query: q }, "memory-search")
  }

  private once(message: Write, target: string) {
    if (this.state.writing[target] || this.heldForStale(message)) return
    this.set({ writing: { ...this.state.writing, [target]: true } })
    this.send(message, target)
  }

  private release(target: string | undefined) {
    if (target && this.state.writing[target]) this.set({ writing: { ...this.state.writing, [target]: false } })
  }

  answerConfirm(confirm: string, yes: boolean) { this.once({ type: "confirm.answer", id: confirm, yes }, `confirm-${confirm}`) }
  stopRun(run?: string) { return this.write(run ? { type: "stop", run } : { type: "stop" }, run ? `run-${run}` : "stop-all", "ok") }

  undo(activity: string, run?: string) {
    if (!run || !this.state.features.includes("run.review")) return this.write({ type: "undo", activity }, `undo-${activity}`, "ok")
    return this.write({ type: "run.review", run, keep: false, activity }, `undo-${activity}`, "ok").then((done) => {
      if (done) this.undidChange(run, activity)
      return done
    })
  }

  async undoDid(did: Did) {
    if (did.run) return Boolean(await this.undo(did.id, did.run))
    const target = `undo-${did.id}`
    const answer = await this.write({ type: "activity.undo", activities: [did.id] }, target, "undone")
    if (answer && !answer.undone.includes(did.id)) this.fail(target, "It changed since, so Remy left it.")
    return Boolean(answer?.undone.includes(did.id))
  }

  loadDid(earlier = false) {
    if (this.state.connection !== "online" || !this.state.features.includes("did.get")) return
    const target = earlier ? "earlier-did" : "load-did"
    if ([...this.session.pending.values()].includes(target)) return
    this.send({ type: "did.get", ...(earlier ? { before: this.state.did?.items.at(-1)?.at } : {}) }, target)
  }

  private undidChange(server: string, activity: string) {
    const run = this.state.runs.find((row) => row.changes?.some((change) => change.activity === activity))?.id ?? server
    const prior = this.session.reviewReceipts.get(run)
    const left = (this.state.runs.find((row) => row.id === run)?.changes ?? [])
      .flatMap((change) => change.activity && change.activity !== activity && (!prior?.remaining || prior.remaining.has(change.activity)) ? [change.activity] : [])
    if (!left.length) return this.finishReview(run)
    this.session.reviewReceipts.set(run, { remaining: new Set(left), retryable: prior?.retryable ?? false })
    this.set({ runs: this.state.runs.map((row) => row.id === run ? this.withReviewReceipt(row) : row) })
  }

  actOnSuggestion(suggestion: string, action: "accept" | "dismiss" | "snooze" | "never", extra: { until?: number; draft?: string } = {}) {
    this.once({ type: "suggestion.act", suggestion, action, ...extra }, `suggestion-${suggestion}`)
  }

  snooze(item: string, until: number, said: string): boolean { return snoozeFeedItem(this.host, item, until, said) }
  private dropSnoozes() { dropActiveSnoozes(this.host) }

  private waitForTaskErrand(id: string, target: string) {
    setTimeout(() => {
      if (this.session.pending.get(id) === target) this.fail(target, "This is taking longer than expected.")
    }, ANSWER_MS)
  }

  cancelTaskErrand(id: string, task: string) {
    if (this.state.connection === "online" && this.state.features.includes("task.errand.cancel")) {
      this.bridge.send({ type: "task.errand.cancel", id, task })
    }
  }

  startTaskHelp(task: Extract<Outbound, { type: "task.help" }>["task"]) {
    const target = `task-help-${task.id}`
    if (this.state.sent[target] === undefined) this.once({ type: "task.help", task, step: true }, target)
  }

  updateTaskDate(task: Extract<Outbound, { type: "tasks.update" }>["task"]) {
    this.once({ type: "tasks.update", task }, `task-date-${task.id}`)
  }

  completeTask(task: string, done: boolean) {
    const target = `task-complete-${task}`
    if (Array.from(this.session.pending.values()).includes(target)) return
    this.send({ type: "tasks.complete", task, done }, target)
  }

  loadCalendar(from: number, to: number, refresh = false, retry = false, quiet: boolean | "now" = false) {
    const c = this.state.calendar, grid = this.state.calendarGrid
    if (quiet === true && !this.session.todayRead?.old(c?.checkedAt)) return
    if (!refresh && c && c.from <= from && c.to >= to && !this.state.errors["load-calendar"]) return
    const changed = !c || c.from !== from || c.to !== to
    if (changed) {
      if (c) {
        this.grid.expireBorrowed("mac")
        this.grid.expireBorrowed("brain")
      }
      this.session.calParts = {}
      this.session.calendarAt = {}
      clearTimeout(this.session.calendarTimer)
      delete this.session.freshAt.calendar
      this.session.waitingForMac.delete("calendar")
    }
    if (!quiet || changed) this.set({ calendar: { from, to, calendars: changed ? [] : c?.calendars ?? [], events: changed ? [] : c?.events ?? [], loading: true } })
    this.cancelReads("load-calendar")
    const id = "calendar-load-" + nextId()
    this.session.todayRead = new TodayRead(id, !!quiet, this.session.todayRead?.gap)
    this.send({ type: "calendar.get", id, from, to, check_today: true, prep: "later", ...(quiet === true && grid ? { also: { from: grid.from, to: grid.to } } : {}), ...(retry ? { retry: true as const } : {}) }, "load-calendar")
  }

  browseCalendar(from: number, to: number, refresh = false, uncached = false) {
    if (isYear(from, to)) this.year.open(from, to, refresh, uncached)
    else this.grid.open(from, to, refresh, uncached)
  }

  closeCalendarGrid() { this.grid.close(); this.year.close() }

  browse(query: string, category: string, more = false) {
    const c = this.state.catalog
    if (more && (!c?.next || c.loading || c.query !== query || c.category !== category)) return
    this.cancelReads("catalog")
    this.set({ catalog: { query, category, apps: more && c ? c.apps : [], total: more && c ? c.total : 0, next: undefined, categories: c?.categories ?? [], loading: true } })
    this.session.browsing = "catalog-" + nextId()
    this.send({ type: "apps.catalog", id: this.session.browsing, query: query.trim() || undefined, category: category || undefined, ready: true, cursor: more ? c?.next : undefined, limit: 60 }, "catalog")
  }

  changeTv(value: boolean | { forget: string }) {
    if (this.state.writing["tv-control"]) return
    const id = nextId()
    this.session.tvChange = { id, value: typeof value === "boolean" ? value : "forget" }
    this.once(typeof value === "boolean" ? { type: "tv.settings", id, on: value } : { type: "tv.forget", id, revision: value.forget }, "tv-control")
  }

  scanTv() {
    this.set({ tv: { found: [], scanning: true, pairing: null } })
    this.sendTv({ type: "tv.scan" })
  }

  pairTv(host: string, name?: string) {
    const brand = this.state.tv.found.find((t) => t.host === host)?.brand
    this.set({ tv: { ...this.state.tv, scanning: false, pairing: { host, name, brand, state: "connecting" } } })
    this.sendTv({ type: "tv.pair", host, name })
  }

  sendTvCode(host: string, code: string) {
    const was = this.state.tv.pairing
    if (was?.host === host) this.set({ tv: { ...this.state.tv, pairing: { ...was, state: "connecting", message: undefined } } })
    this.sendTv({ type: "tv.code", host, code })
  }

  cancelTv() {
    this.clearTvRequest()
    this.clearError("tv")
    this.set({ tv: { ...this.state.tv, scanning: false, pairing: null } })
    this.send({ type: "tv.cancel" })
  }

  private sendTv(message: Extract<Write, { type: "tv.scan" | "tv.pair" | "tv.code" }>) {
    this.clearTvRequest()
    this.session.tvAsk = nextId()
    this.send({ ...message, id: this.session.tvAsk }, "tv")
  }

  private clearTvRequest() {
    if (this.session.tvAsk) this.session.pending.delete(this.session.tvAsk)
    this.session.tvAsk = undefined
  }

  scanStatus() {
    if (!this.state.features.includes("scan.connect")) return
    this.session.scanAsk = nextId()
    this.send({ type: "scan.status", id: this.session.scanAsk })
  }

  private scanAgain(checks: SourceCheck[] = []) {
    const scan = this.state.scan
    if (scan?.state !== "failed" || !scan.retry || this.session.rescanned === scan.connected_at) return
    if (!checks.some(c => c.slug === scan.source && c.status === "ok" && (!scan.connection_key || c.key === scan.connection_key))) return
    this.session.rescanned = scan.connected_at
    this.once({ type: "scan.retry", scan: scan.scan }, "scan-again")
  }

  retryScan() {
    const scan = this.state.scan
    if (scan?.retry) this.once({ type: "scan.retry", scan: scan.scan }, "scan")
  }

  loadTravel(event: CalEvent) {
    if (!event.place) return
    const id = this.send({ type: "travel.get", event: event.id, place: event.place, start: event.start })
    this.session.travelAsked.set(id, { place: event.place, start: event.start })
  }

  hostedAI(paused?: boolean) {
    const { hosted, connection, features } = this.state
    if (connection !== "online" || !features.includes("hosted.settings")) return
    if (paused === undefined) this.once({ type: "hosted.settings" }, "hosted")
    else if (hosted && paused !== hosted.paused) this.once({ type: "hosted.settings", paused, expect: hosted.revision }, "hosted")
  }

  loadUsage() { if (this.state.features.includes("usage.get")) this.send({ type: "usage.get" }) }

  loadEarlier() {
    if (this.state.loadingHistory || !this.state.moreHistory) return
    const before = this.state.turns.find((turn) => turn.conversation !== "mac" && !turn.conversation.startsWith("mac-local-"))?.id
    if (!before) return
    this.set({ loadingHistory: true })
    this.send({ type: "history.get", before, limit: 20 }, "load-earlier")
  }

  private receive(message: Inbound) { routeInboundFrame(this.host, message) }
}
