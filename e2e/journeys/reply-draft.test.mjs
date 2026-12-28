import assert from "node:assert/strict"
import { test } from "node:test"
import { setClockAt } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** A reply waits for a draft he began in that conversation in Gmail itself, so nobody is answered twice. */
const until = async (what, look, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end;) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 100)) } assert.fail(what) }
const keysVars = { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" }
const BEGUN = "Not so fast, I still have to check"
const mail = (rig, name, about) => {
  const { threadId, sender } = rig.services.world.gmail.all.find((one) => one.sender.startsWith(name) && one.subject.includes(about))
  return { thread: threadId, to: /<(.+)>/.exec(sender)[1], drafts: () => rig.services.world.gmail.all.filter((one) => one.threadId === threadId && one.labelIds.includes("DRAFT")).map(({ body }) => body) }
}
const start = async (t, more) => {
  const rig = await startRig({ connected: ["gmail"], keysVars, ...more })
  const me = await person(rig, { width: 1263, height: 686, dark: true })
  t.after(async () => { await me.close(); await rig.stop() })
  me.page.setDefaultTimeout(15_000)
  return { rig, me, outbox: rig.services.outbox }
}

const changes = (rig) => rig.services.calls.filter(({ tool }) => /^GMAIL_(REPLY_TO_THREAD|SEND_|CREATE_EMAIL_DRAFT|UPDATE_DRAFT|DELETE_DRAFT)/.test(tool))

const holdFeed = (mac) => {
  const held = [], emit = mac.emit.bind(mac)
  mac.emit = (event, message) => event === "remy" && ["feed", "feed.detail"].includes(message.type) ? held.push(message) : emit(event, message)
  return () => {
    mac.emit = emit
    for (const message of held) emit("remy", message)
  }
}

setClockAt(Date.parse("2026-12-28T00:08:00-08:00"))

const choose = async (t, scenario, cached) => {
  const { rig, me, outbox } = await start(t, { next: true })
  const { page } = me, dana = mail(rig, "Dana Wu", "Contract")
  const deferred = scenario === "deferred", conflict = scenario === "Mail conflict"
  if (deferred) {
    await page.addInitScript(() => {
      const idle = window.requestIdleCallback.bind(window)
      const waiting = []
      window.requestIdleCallback = (run, options) => options?.timeout === 2000 ? -waiting.push(run) : idle(run, options)
      window.startMail = () => {
        window.requestIdleCallback = idle
        for (const run of waiting) idle(run, { timeout: 2000 })
        return waiting.length
      }
    })
    await page.reload()
  }
  await me.go("Home")
  await me.sees(/Dana/, 60_000)
  const frames = (type) => rig.mac.pageFrames.map(({ message }) => message).filter((one) => one.type === type)
  const reads = () => frames("mail.thread").map(({ thread }) => thread).filter((one) => one?.id === dana.thread)
  const open = async () => {
    await me.go("Mail")
    if (scenario === "incoming" && reads().length) {
      await page.getByRole("button", { name: /^Drafts/ }).first().click()
      await page.getByRole("button", { name: /^Inbox/ }).first().click()
    }
    const name = cached === "subjectless" ? /No subject|Contract redlines/ : /Contract redlines/
    const list = page.locator("[data-mail-list]")
    await list.evaluate((el, id) => {
      const log = []
      const sample = () => {
        const rows = [...el.querySelectorAll('[role=list]:not([aria-busy]) [data-key]')]
        const match = rows.find(row => row.dataset.key.endsWith(":" + id))
        const state = [el.scrollTop, el.clientHeight, rows[0]?.offsetTop, rows.at(-1)?.offsetTop, match?.offsetTop, !!match?.querySelector('[aria-current]')]
        if (String(state) !== String(log.at(-1)) && log.length < 30) log.push(state)
      }
      el.historyOfRow = log
      new MutationObserver(sample).observe(el, { childList: true, subtree: true, attributes: true })
      el.addEventListener("scroll", sample)
      sample()
    }, dana.thread)
    try {
      await page.locator("[aria-label=Conversations] [role=list]:not([aria-busy])").getByRole("button", { name }).first().click()
    } catch (error) {
      t.diagnostic("Before scroll " + JSON.stringify(await list.evaluate(el => el.historyOfRow)))
      await list.evaluate(el => el.scrollTo(0, 0))
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))))
      t.diagnostic("After scroll " + JSON.stringify(await list.evaluate(el => el.historyOfRow.slice(-2))))
      throw error
    }
    await reader.getByRole("heading", { name: cached === "subjectless" ? /No subject/ : name }).waitFor()
  }
  const reader = page.locator("[data-mail-reader]"), writer = reader.locator("[data-mail-writer]"), box = writer.locator("textarea")
  const bound = scenario === "bound" || scenario === "incoming", copy = scenario === "copy", mine = "I'll check by Friday."
  const other = scenario === "Mail" || conflict
  const drop = !other && !deferred && rig.services.begins({ ...dana, body: bound ? "Earlier words" : BEGUN })
  await page.evaluate(() => {
    const later = window.setTimeout.bind(window), cancel = window.clearTimeout.bind(window), held = new Map()
    window.setTimeout = (run, ms, ...args) => {
      if (ms !== 1500) return later(run, ms, ...args)
      const id = later(run, 60000, ...args)
      held.set(id, () => run(...args))
      return id
    }
    window.clearTimeout = (id) => { held.delete(id); cancel(id) }
    window.resumeDrafts = (pauseAgain) => {
      if (!pauseAgain) { window.setTimeout = later; window.clearTimeout = cancel }
      for (const [id, run] of held) { cancel(id); run() }
      held.clear()
    }
  })
  let seed, release
  const saveElsewhere = (account) => rig.mac.ask({ type: "mail.draft.save", base: 0,
    compose: { key: "compose-other", account, thread: dana.thread, text: BEGUN, subject: "Re: Contract redlines", to: [dana.to] } })
  if (cached) {
    const account = await until("no account", () => frames("feed").flatMap(({ items }) => items ?? []).find((one) => one.conversation === dana.thread)?.connection_key)
    seed = await saveElsewhere(account)
    assert.ok(seed.opened && seed.version)
    if (cached === "subjectless") for (const one of rig.services.world.gmail.all) if (one.threadId === dana.thread) one.subject = ""
    await open()
    const held = await until("Mail didn't read the saved thread", () => reads().at(-1))
    await reader.getByRole("status", { name: "Loading conversation" }).waitFor({ state: "hidden" })
    assert.ok(held.messages.some((one) => one.id === seed.opened && one.draft === seed.draft))
    assert.deepEqual([held.saved, held.saved_draft, held.saved_opened, await box.count()], [seed.version, seed.draft, undefined, 0])
    if (cached === "subjectless") assert.equal(held.subject, "")
    await me.go("Home")
  }
  if (copy || bound) {
    await open()
    await reader.getByRole("button", { name: /^Draft / }).first().waitFor()
    assert.ok(reads().at(-1)?.saved_opened)
    if (bound) {
      await reader.getByRole("button", { name: /^Draft / }).first().click()
      assert.equal(await box.inputValue(), "Earlier words")
      await box.fill(mine)
      drop()
      rig.services.begins({ ...dana, body: BEGUN })
    }
    await me.go("Home")
  }
  const previous = reads().at(-1)
  await page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()
  const card = page.getByRole("button", { name: /^Dana Wu/ }).first()
  await card.waitFor({ timeout: 60_000 })
  const details = deferred && holdFeed(rig.mac)
  if (deferred) rig.services.begins({ ...dana, body: BEGUN })
  await card.click()
  const dialog = page.getByRole("dialog"), input = dialog.getByRole("textbox").first()
  if (cached) {
    await until("no saved question", () => frames("feed.detail").some(({ item }) => item?.saved_reply?.version === seed.version && item.seen?.length))
    await until("no saved words on Home", async () => await input.inputValue() === BEGUN)
    await input.fill(mine)
  } else if (deferred) {
    await input.fill(mine)
    await until("no deferred detail", () => frames("feed.detail").some(({ item }) => item?.saved_reply?.gmail === BEGUN))
    details()
  } else if (other) {
    const item = await until("Home hasn't loaded the question", () => frames("feed.detail").map(({ item }) => item).findLast((one) => one?.connection_key && one.seen?.some((id) => rig.services.world.gmail.all.some((message) => message.messageId === id && message.threadId === dana.thread))))
    await input.fill(mine)
    if (conflict) release = holdFeed(rig.mac)
    seed = await saveElsewhere(item.connection_key)
    assert.ok(seed.opened && seed.version)
    if (conflict) {
      await page.evaluate(() => window.resumeDrafts(true))
      const refused = await until("no second-window conflict", () => frames("mail.draft").find((one) => one.changed))
      assert.deepEqual([refused.draft, refused.changed.version, refused.changed.text], [seed.draft, seed.version, BEGUN])
    }
  } else if (!bound) {
    await dialog.getByText(/Your unsent reply is in/).waitFor()
    await input.fill(mine)
  }
  if (!cached) await dialog.getByText(BEGUN, { exact: true }).waitFor()
  assert.equal(await input.inputValue(), mine)
  const choice = seed ?? await until("no Home frame for the displayed draft", () =>
    [...frames("feed").flatMap((one) => [...one.items ?? [], ...one.mail ?? []]), ...frames("feed.detail").map(({ item }) => item)]
      .map((item) => item?.saved_reply).findLast((one) => one?.thread === dana.thread && one.gmail === BEGUN))
  assert.ok(choice?.version)
  if (bound) assert.ok(choice.version > previous.saved)
  if (copy) assert.equal(choice.version, previous.saved)
  if (!cached) {
    if (!bound && !copy) assert.equal(reads().length, 0)
    await dialog.getByRole("button", { name: "Keep this one" }).click()
  }
  if (release) release()
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  return { rig, me, outbox, page, dana, frames, reads, open, reader, writer, box, mine, choice, previous, copy }
}

for (const scenario of ["first read", "copy", "bound"]) test(`Keep this one on Home, Send in Mail before autosave: ${scenario}`, async (t) => {
  const { rig, me, outbox, dana, frames, reads, open, writer, box, mine, choice, previous, copy } = await choose(t, scenario)
  await open()
  assert.equal(await box.inputValue(), mine)
  if (copy) {
    await writer.getByRole("button", { name: "Cc Bcc" }).click()
    await writer.getByLabel("Cc", { exact: true }).fill("ana@example.com,")
    await writer.getByLabel("Bcc", { exact: true }).fill("ben@example.com,")
  }
  await writer.getByRole("button", { name: /^Send/ }).first().click()
  const sent = await until("Mail never handed off the chosen words", () => frames("mail.submit").find(({ compose }) => compose.thread === dana.thread)?.compose)
  const current = reads().at(-1)
  const gmail = rig.services.world.gmail.all.find((one) => one.threadId === dana.thread && one.labelIds.includes("DRAFT"))
  assert.deepEqual([current.saved, sent.base, sent.draft, sent.opened, sent.text], [choice.version, choice.version, current.saved_draft, gmail.messageId, mine])
  assert.deepEqual([sent.opened_cc, sent.opened_people], [[], { to: [dana.to], bcc: [] }])
  assert.equal(frames("mail.draft.save").length, 0)
  await until("the chosen reply never went", () => outbox.length)
  const writes = changes(rig)
  assert.deepEqual(writes.map(({ tool }) => tool), ["GMAIL_REPLY_TO_THREAD"])
  const { recipient_email, extra_recipients, cc, bcc, attachment, message_body } = writes[0].args
  assert.deepEqual([recipient_email, extra_recipients, cc, bcc, attachment, message_body],
    [dana.to, undefined, copy ? ["ana@example.com"] : undefined, copy ? ["ben@example.com"] : undefined, undefined, mine])
  assert.deepEqual(dana.drafts(), [BEGUN])
  t.diagnostic(JSON.stringify({ scenario, before: previous?.saved, home: choice.version, mail: current.saved, send: sent.base, draft: sent.draft, opened: sent.opened, recipient_email, cc, bcc, files: attachment?.length ?? 0, writes: writes.map(({ tool }) => tool) }))
  assert.deepEqual(me.errors, [])
})

const resume = async (page) => {
  await page.evaluate(() => window.resumeDrafts())
}

for (const scenario of ["incoming", "deferred"]) test(`Keep this one on Home: read a new question, then explicitly save the held reply in Mail (${scenario})`, async (t) => {
  const { rig, me, page, dana, frames, reads, open, reader, writer, box, mine, choice } = await choose(t, scenario)
  const before = reads().at(-1)?.seen ?? frames("feed.detail").findLast(({ item }) => item?.saved_reply?.gmail === BEGUN).item.seen
  assert.ok(before.length)
  const next = rig.services.deliver({ from: "Dana Wu <" + dana.to + ">", thread: dana.thread, subject: "Re: Contract redlines, need your OK", body: "Wait, can we set a new date?" })
  if (scenario === "deferred") assert.ok(await page.evaluate(() => window.startMail()) > 0)
  await open()
  await resume(page)
  await reader.getByText(next.body).first().waitFor()
  await until("Mail didn't load the new message", () => reads().at(-1).seen.includes(next.messageId))
  const review = writer.getByRole("button", { name: "Save changes" })
  await review.waitFor()
  const [first] = frames("mail.draft.save")
  assert.deepEqual([first.base, first.compose.shown, first.compose.draft], [choice.version, before, undefined])
  assert.ok(frames("error").some((one) => one.id === first.id))
  assert.deepEqual([changes(rig), dana.drafts(), await box.inputValue()], [[], [BEGUN], mine])
  await review.click()
  const saved = await until("no new revision after checking the question", () => frames("mail.draft").find((one) => one.version > choice.version))
  const second = frames("mail.draft.save")[1]
  assert.deepEqual([second.id, second.base, second.compose.text], [saved.id, choice.version, mine])
  assert.ok(saved.opened && second.compose.shown.includes(next.messageId))
  await until("the reviewed words weren't saved", () => dana.drafts().join() === mine)
  assert.equal(await box.inputValue(), mine)
  assert.deepEqual(changes(rig).map(({ tool }) => tool), ["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_DELETE_DRAFT"])
  assert.equal(frames("mail.send").length + frames("mail.submit").length, 0)
  t.diagnostic(JSON.stringify({ scenario, base: choice.version, refused: first.compose.shown, approved: second.compose.shown, saved: saved.version, writes: changes(rig).map(({ tool }) => tool) }))
  assert.deepEqual(me.errors, [])
})

test("Home shows the revised Gmail reply before another Keep this one can save", async (t) => {
  const { rig, me, page, dana, frames, choice, previous, mine } = await choose(t, "copy")
  const release = holdFeed(rig.mac), revised = "I need to confirm the new date."
  assert.ok(previous.saved_draft)
  rig.services.begins({ ...dana, body: revised, replace: previous.saved_draft })
  await resume(page)
  const first = await until("no save from Home", () => frames("mail.draft.save")[0])
  const refused = await until("no new version", () => frames("mail.draft").find((one) => one.id === first.id))
  assert.deepEqual([first.base, first.compose.draft, refused.changed.text], [choice.version, undefined, undefined])
  assert.ok(refused.changed.version > choice.version)
  await page.getByRole("button", { name: /^Dana Wu/ }).first().click()
  const dialog = page.getByRole("dialog"), keep = dialog.getByRole("button", { name: "Keep this one" })
  await dialog.getByText(/You have another reply in/).waitFor()
  assert.equal(await keep.count(), 0)
  release()
  await dialog.getByText(revised, { exact: true }).waitFor()
  assert.deepEqual([changes(rig), dana.drafts(), frames("mail.draft.save").length], [[], [revised], 1])
  assert.equal(await dialog.getByRole("textbox").first().inputValue(), mine)
  await keep.click()
  const saved = await until("the new choice wasn't saved", () => frames("mail.draft").find((one) => one.version > refused.changed.version))
  const second = frames("mail.draft.save")[1]
  assert.deepEqual([second.id, second.base, second.compose.text], [saved.id, refused.changed.version, mine])
  await until("the new words didn't replace the reviewed draft", () => dana.drafts().join() === mine)
  assert.deepEqual(changes(rig).map(({ tool }) => tool), ["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_DELETE_DRAFT"])
  t.diagnostic(JSON.stringify({ scenario: "fresh choice", old: first.base, refused: refused.changed.version, selected: second.base, saved: saved.version }))
  assert.deepEqual(me.errors, [])
})

const otherKey = "reply-to-dismiss"

const holdOther = async (rig, frames) => {
  const { thread, to } = mail(rig, "Priya Shah", "deck")
  const account = frames("feed.detail").findLast((one) => one.item?.connection_key).item.connection_key
  const shown = rig.services.world.gmail.all.filter((one) => one.threadId === thread).map((one) => one.messageId)
  const compose = { key: otherKey, account, thread, shown, to: [to], subject: "Re: Deck", text: "Checking the deck." }
  const { review } = await rig.mac.ask({ type: "mail.review", compose })
  const answer = await rig.mac.ask({ type: "mail.submit", compose, ticket: review.ticket, hold: 30_000 })
  assert.ok(answer.items.some((one) => one.key === otherKey && one.state === "held"))
}

const dismissOther = async (mac, page, frames, held, order) => {
  assert.ok(frames("mail.outbox").at(-1).items.some((one) => one.key === otherKey && one.state === "failed"))
  const received = [], emit = mac.emit.bind(mac)
  mac.emit = (event, message) => event === "remy" && message.type === "mail.outbox" ? received.push(message) : emit(event, message)
  await page.getByRole("button", { name: "Dismiss", exact: true }).first().click()
  const clear = await until("no Dismiss", () => frames("mail.outbox.clear").find((one) => one.key === otherKey))
  const response = await until("no answer to Dismiss", () => received.find((one) => one.id === clear.id))
  const push = await until("no push on Dismiss", () => received.find((one) => !one.id && !one.items.some((item) => item.key === otherKey)))
  mac.emit = emit
  const bare = structuredClone(held)
  delete bare.compose.opened_people
  delete bare.compose.opened_cc
  for (const message of [response, push]) assert.deepEqual(message.items, [bare])
  await page.evaluate((messages) => {
    for (const message of messages) window.remy.receive(message)
  }, order === "response-first" ? [response, push] : [push, response])
  assert.ok(Date.now() < held.due)
}

const first = { name: "note.txt", mime: "text/plain", key: "upload-1", size: 4 }
const cachedCases = ["normal", "subjectless"].flatMap((subject) => [false, true].map((upload) => ({ subject, upload })))
const label = ({ subject, upload }) => subject ? `, cached ${subject}, upload: ${upload}` : ""
const reviewed = (frames, press) => {
  const reviews = frames("mail.review")
  const answer = reviews.find((one) => one.review?.ticket === press.ticket)
  assert.ok(press.ticket && answer)
  assert.deepEqual(reviews.find((one) => one.compose && one.id === answer.id)?.compose, press.compose)
}

const editMail = async (t, bound, cache, order, { subject, upload }) => {
  const { rig, me, outbox, page, dana, frames, reads, open, writer, box, mine, choice } = await choose(t, bound ? "Mail conflict" : "Mail", subject)
  const attempts = () => frames("mail.draft.save").slice(bound && !subject ? 1 : 0)
  if (cache === "cold") {
    if (order) await holdOther(rig, frames)
    await rig.cloud.crash()
    await until("Mail never reconnected", () => rig.mac.connected && rig.mac.features)
  }
  await open()
  assert.equal(await box.inputValue(), mine)
  const current = reads().at(-1)
  assert.deepEqual([current.saved, current.saved_draft, current.saved_opened], [choice.version, choice.draft, undefined])
  assert.ok(current.messages.some((one) => one.id === choice.opened && one.draft === choice.draft))
  if (upload) {
    const mac = rig.mac, receive = mac.receive.bind(mac)
    mac.receive = (message) => message.type === "mail.attach" ? mac.send({ type: "mail.attached", id: message.id, key: first.key }) : receive(message)
    const buffer = Buffer.from("note")
    await writer.locator("input[type=file]").setInputFiles({ name: first.name, mimeType: first.mime, buffer })
    const file = await until("no upload", () => frames("mail.attach")[0])
    mac.receive = receive
    assert.deepEqual([file.name, file.mime, file.data], [first.name, first.mime, buffer.toString("base64")])
    await writer.getByRole("progressbar", { name: /Attaching/ }).waitFor({ state: "hidden" })
    await writer.getByRole("button", { name: "Remove " + first.name }).waitFor()
  }
  await writer.getByLabel("To", { exact: true }).fill("pat@example.com,")
  await writer.getByRole("button", { name: "Cc Bcc" }).click()
  await writer.getByLabel("Cc", { exact: true }).fill("ana@example.com,")
  await writer.getByLabel("Bcc", { exact: true }).fill("ben@example.com,")
  assert.equal(attempts().length, 0)
  const before = changes(rig).length
  assert.equal(before, 1)
  const writes = () => changes(rig).slice(before)
  const revise = () => rig.services.begins({ ...dana, body: BEGUN, replace: choice.draft })
  const check = (compose, args) => {
    assert.deepEqual([compose.files, compose.opened_files, compose.opened_uploads, compose.draft_files], [upload ? [first] : undefined, undefined, undefined, undefined])
    if (subject === "subjectless") assert.equal(compose.subject, "Re:")
    if (args) assert.deepEqual(args.attachment, upload ? [{ s3key: first.key, name: first.name, mimetype: first.mime }] : undefined)
  }
  return { rig, me, outbox, page, dana, frames, writer, box, mine, choice, attempts, writes, revise, check }
}

const edits = ["warm", "cold", "stale"].flatMap((cache) => ["save", "bound save", "send"].map((action) => ({ cache, action })))
for (const fixture of cachedCases) for (const cache of ["warm", "cold"]) for (const action of ["bound save", "send"]) edits.push({ ...fixture, cache, action })
for (const edit of edits) test(`Mail reply chosen on Home: edit To, Cc and Bcc and ${edit.action}, ${edit.cache}${label(edit)}`, async (t) => {
  const { action, cache } = edit, bound = action === "bound save"
  const { me, outbox, page, dana, frames, writer, mine, choice, attempts, writes, revise, check } = await editMail(t, bound, cache, undefined, edit)
  const send = action === "send", stale = cache === "stale"
  let compose
  if (send) {
    await writer.getByRole("button", { name: /^Send/ }).first().click()
    compose = await until("Mail never handed off the edited reply", () => frames("mail.submit").at(-1)?.compose)
    reviewed(frames, frames("mail.submit").at(-1))
    assert.deepEqual([compose.base, compose.draft, frames("mail.draft.save").length], [choice.version, choice.draft, 0])
    if (stale) {
      revise()
      await until("the new revision didn't stop delivery", () => frames("mail.outbox").some((one) => one.items?.some((it) => it.key === compose.key && it.state === "failed")))
    } else {
      await until("the edited reply never went", () => outbox.length && !dana.drafts().length)
      assert.deepEqual(writes().map(({ tool }) => tool), ["GMAIL_REPLY_TO_THREAD", "GMAIL_DELETE_DRAFT"])
    }
  } else {
    if (stale) revise()
    await resume(page)
    const request = await until("Mail never saved the edit", () => attempts()[0])
    compose = request.compose
    assert.deepEqual([request.base, compose.draft, compose.opened], [choice.version, bound ? choice.draft : undefined, undefined])
    const ack = await until("no answer to the save", () => [...frames("mail.draft"), ...frames("error")].find((one) => one.id === request.id))
    if (stale) assert.ok(ack.changed || ack.type === "error")
    else {
      assert.ok(ack.version > choice.version && ack.opened && ack.opened !== choice.opened && ack.draft === choice.draft)
      assert.deepEqual(writes().map(({ tool }) => tool), ["GMAIL_UPDATE_DRAFT"])
    }
  }
  const recipients = [[dana.to, "pat@example.com"], ["ana@example.com"], ["ben@example.com"]]
  assert.deepEqual([compose.to, compose.cc, compose.bcc, compose.text], [...recipients, mine])
  assert.ok(compose.shown?.length)
  if (stale) assert.deepEqual([writes(), dana.drafts(), outbox], [[], [BEGUN], []])
  else {
    const { recipient_email, extra_recipients, cc, bcc, message_body, body } = writes()[0].args
    assert.deepEqual([[recipient_email, ...extra_recipients], cc, bcc, message_body ?? body], [...recipients, mine])
  }
  check(compose, writes()[0]?.args)
  assert.equal(frames("mail.submit").length, Number(send))
  t.diagnostic(JSON.stringify({ scenario: "Mail", ...edit, base: choice.version, draft: compose.draft, original: { opened: choice.opened, to: [dana.to], cc: [], bcc: [] }, recipients, writes: writes().map(({ tool }) => tool) }))
  assert.deepEqual(me.errors, [])
})

const holdOutbox = (mac, page) => {
  const received = [], emit = mac.emit.bind(mac)
  mac.emit = (event, message) => event === "remy" && message.type === "mail.outbox" ? received.push(message) : emit(event, message)
  const give = (message) => page.evaluate((one) => window.remy.receive(one), message)
  return async (press) => {
    const { key } = press.compose
    const push = await until("no held push", () => received.find((one) => !one.id && one.items.some((item) => item.key === key && item.state === "held")))
    const ack = await until("no submit receipt", () => received.find((one) => one.id === press.id))
    const bare = structuredClone(ack.items.find((one) => one.key === key))
    delete bare.compose.opened_people
    delete bare.compose.opened_cc
    assert.deepEqual(push.items, [bare])
    await give(push)
    const finish = async (undo) => {
      const removal = await until("no removal push", () => received.slice(received.indexOf(push) + 1).find((one) => !one.id && !one.items.some((item) => item.key === key)))
      const taken = await until("no Undo receipt", () => received.find((one) => one.id === undo.id))
      assert.ok(Date.now() < bare.due)
      mac.emit = emit
      await give(ack)
      await give(removal)
      await give(taken)
      return taken
    }
    return { held: ack.items.find((one) => one.key === key), finish }
  }
}

const undoCases = [["warm"], ["cold"], ["incoming"], ["revision"], ["cold", "response-first"], ["cold", "push-first"], ["incoming", "push-first"], ["revision", "response-first"]]
const holds = [false, true].flatMap((bound) => undoCases.map(([after, order]) => ({ bound, after, order })))
for (const fixture of cachedCases) for (const order of ["response-first", "push-first"]) holds.push({ ...fixture, bound: true, after: "cold", order })
for (const after of ["incoming", "revision"]) holds.push({ subject: "subjectless", upload: true, bound: true, after, order: "push-first" })
for (const bound of [false, true]) holds.push({ bound, after: "cold", early: true })
for (const fixture of cachedCases) holds.push({ ...fixture, bound: true, after: "cold", early: true })
for (const after of ["incoming", "revision"]) holds.push({ subject: "subjectless", upload: true, bound: true, after, early: true })
for (const edit of holds) test(`Undo a held Mail reply chosen on Home, then autosave the edited recipients: ${edit.after}${edit.early ? ", before submit ACK" : ""}, bound: ${edit.bound}${edit.order ? `, Dismiss ${edit.order}` : ""}${label(edit)}`, async (t) => {
  const { after, order, bound } = edit, cache = after === "warm" ? "warm" : "cold"
  const { rig, me, outbox, page, dana, frames, writer, box, mine, choice, attempts, writes, revise, check } = await editMail(t, bound, cache, order, edit)
  const recipients = [[dana.to, "pat@example.com"], ["ana@example.com"], ["ben@example.com"]]
  const payload = (mail) => [mail.to, mail.cc, mail.bcc, mail.text, mail.draft, mail.shown]
  const pause = edit.early && holdOutbox(rig.mac, page)
  await writer.getByRole("button", { name: /^Send/ }).first().click()
  const press = await until("no immediate Send", () => frames("mail.submit")[0])
  const { key, shown } = press.compose
  assert.ok(shown?.length)
  assert.deepEqual([press.compose.base, press.compose.opened, ...payload(press.compose)], [choice.version, undefined, ...recipients, mine, choice.draft, shown])
  const paused = pause && await pause(press)
  const held = paused ? paused.held : await until("no held acknowledgment", () => frames("mail.outbox").find((one) => one.id === press.id)?.items.find((one) => one.key === key && one.state === "held"))
  assert.deepEqual([held.compose.base, held.compose.opened, ...payload(held.compose)], [choice.version, choice.opened, ...payload(press.compose)])
  assert.deepEqual([held.compose.opened_people, held.compose.opened_cc], [{ to: [dana.to], bcc: [] }, []])
  reviewed(frames, press)
  check(press.compose)
  check(held.compose)
  if (order) await dismissOther(rig.mac, page, frames, held, order)
  await page.getByRole("button", { name: "Undo", exact: true }).first().click()
  const undo = await until("Undo didn't reach Brain", () => frames("mail.unsend").find((one) => one.key === key))
  const taken = paused ? await paused.finish(undo) : await until("Undo wasn't confirmed", () => frames("mail.outbox").find((one) => one.id === undo.id))
  assert.ok(!taken.items.some((one) => one.key === key))
  assert.deepEqual([await box.inputValue(), attempts(), writes(), dana.drafts(), outbox], [mine, [], [], [BEGUN], []])
  if (after === "revision") revise()
  if (after === "incoming") rig.services.deliver({ from: "Dana Wu <" + dana.to + ">", thread: dana.thread, subject: "Re: Contract redlines", body: "Wait, can we set a new date?" })
  await resume(page)
  const request = await until("no autosave after Undo", () => attempts()[0])
  assert.notEqual(request.compose.key, key)
  assert.deepEqual([request.base, request.compose.opened, ...payload(request.compose)], [choice.version, choice.opened, ...payload(press.compose)])
  assert.deepEqual([request.compose.opened_people, request.compose.opened_cc], [{ to: [dana.to], bcc: [] }, []])
  const ack = await until("no answer after Undo", () => [...frames("mail.draft"), ...frames("error")].find((one) => one.id === request.id))
  if (after === "warm" || after === "cold") {
    assert.ok(ack.version > choice.version && ack.draft === choice.draft && ack.opened && ack.opened !== choice.opened)
    assert.deepEqual(writes().map(({ tool }) => tool), ["GMAIL_UPDATE_DRAFT"])
    const { recipient_email, extra_recipients, cc, bcc, body, message_body } = writes()[0].args
    assert.deepEqual([[recipient_email, ...extra_recipients], cc, bcc, body ?? message_body, dana.drafts()], [...recipients, mine, [mine]])
  } else {
    assert.ok(ack.changed || ack.type === "error")
    assert.deepEqual([writes(), dana.drafts(), await box.inputValue()], [[], [BEGUN], mine])
  }
  assert.deepEqual([attempts().length, frames("mail.submit").length, frames("mail.send").length, outbox, me.errors], [1, 1, 0, [], []])
  check(request.compose, writes()[0]?.args)
  t.diagnostic(JSON.stringify({ scenario: "Undo", ...edit, cache, opened: choice.opened, saves: attempts().length, writes: writes().map(({ tool }) => tool), delivered: outbox.length }))
})

const onHome = async (t, duringReview) => {
  const { rig, me, outbox } = await start(t, { next: true })
  const card = async (who) => {
    await me.page.getByRole("button", { name: who }).first().click()
    return me.page.getByRole("dialog")
  }
  await me.go("Home")
  await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()

  const HIS = "The deck looks good."
  const priya = mail(rig, "Priya Shah", "Q4 deck")
  let dialog = await card(/^Priya Shah/)
  await dialog.getByRole("textbox").first().fill(HIS)
  await until("his words aren't saved", () => priya.drafts().includes(HIS))
  const frames = (type) => rig.mac.pageFrames.map(({ message }) => message).filter((one) => one.type === type)
  const review = dialog.getByRole("region", { name: "Gmail reply review" }).filter({ hasText: "To " + priya.to })
  await until("no review of the saved reply", () => frames("feed.review").some(({ reply }) => reply?.text === HIS && reply.over))
  await review.waitFor()
  const drop = rig.services.begins({ ...priya, body: BEGUN })
  const button = () => dialog.getByRole("button", { name: /^Send/ }).first()
  const send = () => button().click()
  const submits = () => frames("feed.submit")
  const receive = rig.mac.receive.bind(rig.mac)
  let pending
  rig.mac.receive = (message) => {
    const first = submits()[0]?.replies[0]
    if (message.type === "feed.review" && first && message.reply.item === first.item && message.reply.over > first.over) {
      pending = message
      rig.mac.receive = receive
    } else receive(message)
  }
  await send()
  await dialog.getByText(/You have an unsent draft in that conversation, so nothing was sent\. Finish or delete it in Gmail first/).first().waitFor()
  await dialog.getByRole("button", { name: "Open in Gmail" }).last().waitFor()
  await me.shot("home-held")
  assert.deepEqual(outbox, [])
  assert.equal(await dialog.getByRole("textbox").first().inputValue(), HIS)
  assert.deepEqual(priya.drafts().sort(), [HIS, BEGUN].sort())
  if (!duringReview) drop()
  const request = await until("no review after the refused Send", () => pending)
  const [first] = submits()[0].replies
  const before = changes(rig).length
  if (duringReview) rig.services.afterThreadRead = (thread) => {
    if (thread !== priya.thread) return
    delete rig.services.afterThreadRead
    drop()
  }
  receive(request)
  const reviews = () => frames("feed.review").filter((one) => one.reply?.item === first.item && one.reply.over === request.reply.over)
  const answer = (message) => frames("feed.review").find((one) => one.review && one.id === message.id).review
  if (duringReview) {
    const status = dialog.getByRole("status").filter({ hasText: /Can.t verify this conversation/ })
    await status.waitFor()
    assert.ok(await button().isDisabled())
    const refused = answer(request)
    assert.ok(refused.checkOnly && refused.ticket)
    await until("the failed review wasn't cancelled", () => frames("feed.review.cancel").some((one) => one.ticket === refused.ticket))
    assert.deepEqual(priya.drafts(), [HIS])
    assert.equal(await dialog.getByRole("textbox").first().inputValue(), HIS)
    assert.equal(reviews().length, 1)
    await status.getByRole("button", { name: "Check again" }).click()
  }
  await review.waitFor()
  assert.equal(reviews().length, duringReview ? 2 : 1)
  const fresh = reviews().at(-1)
  assert.deepEqual(fresh.reply, request.reply)
  const approval = answer(fresh)
  assert.ok(!approval.checkOnly && approval.ticket && approval.ticket !== first.ticket)
  assert.deepEqual([submits().length, changes(rig).slice(before), outbox], [1, [], []])
  await send()
  await until("his reply never went", () => outbox.length)
  await dialog.waitFor({ state: "hidden" })
  assert.deepEqual(outbox.map(({ to, body }) => [to, body]), [[priya.to, HIS]])
  assert.equal(submits().length, 2)
  const second = submits()[1]
  assert.deepEqual(second.replies, [{ ...request.reply, ticket: approval.ticket }])
  assert.deepEqual(frames("feed").find((one) => one.id === second.id).sent, [first.item])
  assert.deepEqual(changes(rig).filter(({ tool }) => /^GMAIL_(REPLY_TO_THREAD|SEND_)/.test(tool)).map(({ tool }) => tool), ["GMAIL_REPLY_TO_THREAD"])
  assert.deepEqual(me.errors, [])
  if (duringReview) return

  outbox.length = 0
  const dana = mail(rig, "Dana Wu", "Contract")
  rig.services.begins({ ...dana, body: BEGUN })
  dialog = await card(/^Dana Wu/)
  await dialog.getByText(/Your unsent reply is in/).waitFor()
  await dialog.getByRole("textbox").first().fill("Both are fine.")
  await dialog.getByText(BEGUN, { exact: true }).waitFor()
  await me.shot("home-begun-before")
  await dialog.getByRole("button", { name: "Keep this one" }).click()
  await until("Gmail has only the one he kept", () => dana.drafts().join() === "Both are fine.")
  await send()
  await until("the reply he kept never went", () => outbox.length)
  assert.deepEqual(outbox.map(({ to, body }) => [to, body]), [[dana.to, "Both are fine."]])
  assert.deepEqual(me.errors, [])
}

test("on Home, his words wait on the card for that draft, and go once it's gone or he keeps them over it", (t) => onHome(t, false))
test("on Home, deleting a draft during review needs Check again and another explicit Send", (t) => onHome(t, true))

test("in Chat, he is asked again, told that draft stays, and his next yes sends once", async (t) => {
  const { rig, me, outbox } = await start(t)
  const jordan = mail(rig, "Jordan Lee", "Dinner")
  const cards = () => rig.mac.frames.filter(({ message }) => message.type === "confirm").map(({ message }) => message)
  await me.go("Chat")
  await me.ask("Reply to Jordan saying we are in")
  await until("he wasn't asked", () => cards().length)
  rig.services.begins({ ...jordan, body: BEGUN })
  await me.ask("Yes")
  await until("he wasn't asked again", () => cards().length === 2)
  await me.sees(/You have an unsent draft in that conversation, so nothing was sent\. If you send this, that draft stays/)
  await me.shot("chat-draft-held")
  assert.deepEqual(outbox, [])
  await me.ask("Yes")
  await until("the second yes sent nothing", () => outbox.length)
  assert.deepEqual([outbox.map(({ to }) => to), jordan.drafts(), cards().length], [[jordan.to], [BEGUN], 2])
  assert.deepEqual(me.errors, [])
})
