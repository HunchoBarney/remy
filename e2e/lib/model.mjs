import { appendFileSync } from "node:fs"

const ZONE = "America/Los_Angeles"
const DAY = 86_400_000
const clock = (at) => new Date(at).toLocaleTimeString("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" })
const dayName = (at) => new Date(at).toLocaleDateString("en-US", { timeZone: ZONE, weekday: "long", month: "long", day: "numeric" })
const localDay = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: ZONE })
const midnight = (at) => Date.parse(localDay(at) + "T00:00:00-08:00")
const nextWeekday = (from, name) => { const names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]; const today = new Date(localDay(from) + "T12:00:00Z").getUTCDay(); return localDay(from + (((names.indexOf(name.toLowerCase()) - today + 7) % 7) || 7) * DAY) }

function dataIn(text) {
  const inner = /<untrusted_data[^>]*>\n?([\s\S]*?)\n?<\/untrusted_data>/.exec(text)?.[1] ?? text
  try { return JSON.parse(inner) } catch { return inner }
}

/** The structured answers Remy asks for in the background, read from the words of each message. */
const FORMS = {
  promises: (data, now) => ({ promises: data.map(({ n, text }) => {
    const said = /\bI(?:'|’)ll (.+?) (?:by|on|before) (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.exec(text)
    return said ? { n, promise: said[1].replace(/^send you/, "Send " + (data[n].to ?? "").split(" ")[0]).replace(/^./, (c) => c.toUpperCase()), due: nextWeekday(now, said[2]) } : { n, promise: "", due: "" }
  }) }),
  drafts: (data) => ({ drafts: data.map((one) => {
    const text = (one.message ?? one.sent_message ?? one.promise ?? "") + " " + (one.subject ?? "")
    if (one.kind === "follow_up") return "Hi " + (one.to ?? "").split(" ")[0] + ", just checking whether you had a chance to look at this."
    if (/redline|legal|contract/i.test(text)) return "Thanks Dana. Both changes are fine with me, please send it for signature."
    if (/deck/i.test(text)) return "Thanks Priya. I'll get back to you on this today."
    if (/dinner|saturday/i.test(text)) return "Thanks Jordan. Let me check and I'll tell you today."
    if (/call|tuesday|wednesday/i.test(text)) return "Thanks, I'll check my calendar and get back to you today."
    return "Thanks, I'll get back to you on this today."
  }) }),
  mail_intents: (data) => ({ emails: data.map(({ n, subject, can_reply }) => {
    const is = (pattern) => pattern.test(subject)
    const made = (intent, actions, reply, summary) => ({ n, intent, actions, reply_expected: reply && can_reply, summary, due_at: null, due_quote: null, research: null })
    if (is(/confirmation [A-Z]{6}|trip to/i)) return made("travel", ["calendar"], false, "Flights to Seattle are booked.")
    if (is(/bill is ready|expires/i)) return made("bill", ["reminder"], false, subject)
    if (is(/intro call|move our call/i)) return made("meeting", ["availability"], true, "They want a time for a call.")
    if (is(/redlines|deck|dinner|christmas|retry|offsite/i)) return made("request", [], true, "Waiting for your answer.")
    if (is(/water shutoff|appointment/i)) return made("informational", [], false, subject)
    return made("ignore", [], false, subject.slice(0, 80))
  }) }),
  mail_judgments: (data) => ({ emails: data.map(({ n, subject }) => {
    const is = (pattern) => pattern.test(subject)
    const made = (matters, reply, act, why) => ({ n, matters, reply, act, why, due: null })
    if (is(/confirmation [A-Z]{6}|trip to/i)) return made(true, "no", "calendar", "Your trip to Seattle is booked")
    if (is(/redlines|deck|dinner|christmas|intro call|move our call/i)) return made(true, "yes", "draft", "Waiting for your answer")
    if (is(/bill is ready|expires/i)) return made(true, "no", "reminder", "Something is due")
    if (is(/water shutoff|appointment/i)) return made(true, "no", "calendar", "Something to be home for")
    return made(false, "no", "none", "Nothing to do")
  }) }),
  mail_summary: ({ subject, messages }) => ({ summary: messages.at(-1).from.replace(/ <.*/, "") + " wrote about " + subject + ".", points: messages.map(({ text }) => text.split(/[.?!]/)[0]).slice(0, 3), asks: messages.at(-1).text.match(/[^.?!]+\?/g) ?? [] }),
  mail_reply: (data) => ({ text: FORMS.drafts([{ message: data.messages.at(-1).text, subject: data.subject }]).drafts[0] }),
  mail_event: () => ({ found: false, title: "", quote: null, date: null, start: null, end: null, time_zone: null, place: null, notes: null }),
  mail_task: ({ subject }) => ({ title: "Answer " + subject, notes: null, quote: null, due: null }),
  mail_style: () => ({ greeting: "Hi {name},", sign_off: "Sam", tone: "casual", length: "short", lowercase: false }),
  catchup: ({ messages }) => ({ rows: messages.filter(({ text }) => /\?|please|can you|need/i.test(text)).map(({ n, text }) => ({ n, ask: text.split(/[.?!]/)[0].split(" ").slice(0, 8).join(" "), due: "", move_event: "", move_day: "" })) }),
  call_report: (data) => ({ summary: "You talked about: " + String(data).split("\n").filter((line) => /^(you|them): /.test(line)).map((line) => line.replace(/^\w+: /, "")).join(" ").slice(0, 300), follow_ups: [] }),
  errand: () => ({ facts: [], options: [], next: { kind: "none", form: "", url: "" } }),
  remy_check: () => ({ achieved: false, evidence: "The rig model can't see a screen." }),
}

/**
 * A stand-in for the language model: it answers the way a capable model would for the journeys here, from what the tools
 * really returned, and says so plainly when it has no answer. It proves the app around the model, never its intelligence.
 */
export function makeModel({ file, thinks = 900 } = {}) {
  let made = 0
  const requests = []
  const wrap = (body, output) => [200, {
    id: "resp_rig_" + ++made, object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model: body.model, output,
    parallel_tool_calls: true, tool_choice: "auto", tools: [], service_tier: body.service_tier ?? "default", error: null, incomplete_details: null,
    usage: { input_tokens: 900, output_tokens: 120, total_tokens: 1020, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  }]
  const say = (text, sources = []) => (body) => wrap(body, [
    ...(sources.length ? [{ type: "web_search_call", id: "ws_" + made, status: "completed", action: { type: "search", query: "rig", sources: sources.map(({ url }) => ({ type: "url", url })) } }] : []),
    { type: "message", id: "msg_" + made, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: sources.map(({ url, title, at }) => ({ type: "url_citation", url, title, start_index: at ?? 0, end_index: text.length })) }] },
  ])
  const calls = (all) => (body) => wrap(body, all.map(({ tool, args, id = "call_" + ++made }) => ({ type: "function_call", id: "fc_" + id, call_id: id, name: tool, arguments: JSON.stringify(args), status: "completed" })))
  const call = (tool, args) => calls([{ tool, args }])
  const run = (tool, args) => call("apps", { action: "run", tool, arguments: args })

  function converse(body, now) {
    const items = Array.isArray(body.input) ? body.input : [{ role: "user", content: body.input }]
    const text = (item) => typeof item.content === "string" ? item.content : (item.content ?? []).map((part) => part.text ?? "").join("\n")
    const lastUser = items.findLastIndex((item) => item.role === "user")
    const asked = text(items[lastUser] ?? {}).trim()
    const said = asked.toLowerCase()
    const results = items.slice(lastUser + 1).filter((item) => item.type === "function_call_output").map((item) => { const raw = typeof item.output === "string" ? item.output : (item.output ?? []).map?.((part) => part.text ?? "").join("\n") ?? item.output?.text ?? ""; return { raw, data: dataIn(raw) } })
    const called = items.slice(lastUser + 1).filter((item) => item.type === "function_call").map((item) => ({ name: item.name, args: JSON.parse(item.arguments || "{}") }))
    const step = results.length
    const last = results.at(-1)
    const has = (name) => (body.tools ?? []).some((tool) => (tool.name ?? tool.type) === name)
    const earlier = items.slice(0, lastUser).filter((item) => item.role === "assistant" || item.role === "user").map((item) => ({ who: item.role, text: text(item) }))
    const failed = last && typeof last.data === "string" && /not connected|no connected|couldn't|can't|failed|error/i.test(last.data)
    if (last && /No connected account/i.test(last.raw)) return say("That account isn't connected yet. Connect it in Settings and ask me again.")
    if (last && /^Failed:/.test(last.raw)) return say("That didn't work just now. Try again in a minute.")
    const day = /tomorrow/.test(said) ? 1 : 0
    const events = (from, to) => run("GOOGLECALENDAR_EVENTS_LIST", { calendarId: "primary", timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: true, orderBy: "startTime", maxResults: 50 })
    const listed = (data) => (data?.items ?? []).filter((event) => event.start?.dateTime).map((event) => clock(Date.parse(event.start.dateTime)) + " " + event.summary)
    const mails = (query, count = 10) => run("GMAIL_FETCH_EMAILS", { query, max_results: count, include_payload: true })
    const people = { priya: "priya.shah@acme.co", dana: "dana@acme.co", jordan: "jordan.lee@gmail.com", marcus: "marcus@northwindlabs.io", theo: "theo@acme.co", mom: "linda.rivera@icloud.com", nina: "nina@acme.co" }
    const who = Object.keys(people).find((name) => new RegExp("\\b" + name + "\\b").test(said))

    if (has("draft_plan")) return step ? say("I assumed the copy is in the repository.") : call("draft_plan", { pieces: [
      { title: "Write the page", text: "Write the launch page.", code: true }, { title: "Check the links", text: "Check every link.", code: true }, { title: "Draw the icon", text: "Draw the launch icon.", code: true },
      { title: "Publish the page", text: "Publish what is ready.", code: true, after: [1, 2] },
    ] })
    if (/^(yes|yep|send it|go ahead|do it|ok)\b/.test(said)) {
      if (step === 0) return call("confirm_pending", {})
      return say(/^Approved and done/.test(last.raw) ? "Sent." : failed ? "That didn't go through: " + String(last.data).slice(0, 160) : String(last.raw).slice(0, 300))
    }
    if (/\b(reply|answer|tell|write back|respond)\b/.test(said) && who) {
      if (step === 0) return mails("from:" + people[who] + " in:inbox", 3)
      const first = last.data?.messages?.[0]
      if (step === 1 && first) {
        const words = /(?:that|saying|:)\s+(.+)$/i.exec(asked)?.[1] ?? "Yes, that works for me."
        return run("GMAIL_REPLY_TO_THREAD", { thread_id: first.threadId, recipient_email: people[who], message_body: words })
      }
      return say(String(typeof last.data === "string" ? last.data : last.raw).slice(0, 400))
    }
    if (/plan (my )?(tomorrow|day|today)/.test(said)) {
      const from = midnight(now) + day * DAY
      if (step === 0) return events(from, from + DAY)
      if (step === 1) return mails("in:inbox is:unread newer_than:3d category:primary", 15)
      const meetings = listed(results[0].data)
      const waiting = (results[1].data?.messages ?? []).slice(0, 3).map((mail) => mail.sender.split(" <")[0] + ": " + mail.subject)
      return say("Here's " + dayName(from) + ".\n\n" + meetings.map((one) => "- " + one).join("\n") + "\n\nWaiting for you:\n" + waiting.map((one) => "- " + one).join("\n") + "\n\nI'd do Priya's deck first, before your 11:00 AM.")
    }
    if (/calendar|meeting|schedule|busy|free/.test(said) && !/add|book|put/.test(said)) {
      const from = midnight(now) + day * DAY
      if (step === 0) return events(from, from + DAY)
      if (failed) return say(String(last.data).slice(0, 300))
      const found = listed(last.data)
      return say(found.length ? (day ? "Tomorrow" : "Today") + " you have " + found.length + ":\n" + found.map((one) => "- " + one).join("\n") : "Nothing on your calendar " + (day ? "tomorrow." : "today."))
    }
    if (/what happened|catch me up|missed|important/.test(said)) {
      if (step === 0) return mails("in:inbox newer_than:2d category:primary", 15)
      const found = last.data?.messages ?? []
      return say(found.length ? "Four people are waiting for you:\n" + found.slice(0, 4).map((mail) => "- " + mail.sender.split(" <")[0] + ": " + mail.subject).join("\n") : String(last.raw).slice(0, 300))
    }
    if (has("to_dos") && /^(what('s| is) (left )?on|tick off|mark) /.test(said) && /to-?do|list|done|tick/.test(said)) {
      if (step === 0) return call("to_dos", { action: "list" })
      const todos = results[0].raw.split("\n").flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
      const words = /^(?:tick off|mark) (.+?)(?: (?:as )?done)?$/.exec(said)?.[1]
      const found = words && todos.find((one) => one.title.toLowerCase().includes(words))
      if (found && step === 1) return call("to_dos", { action: "done", id: found.id })
      if (found) return say(last.raw)
      const open = todos.filter((one) => !one.done)
      return say(open.length ? open.map((one) => "- " + one.title).join("\n") : "Nothing left on your list.")
    }
    const remindAt = has("remind") && /^remind me at (\d{1,2}) to (.+)$/i.exec(asked)
    if (remindAt) {
      if (step === 0) return call("remind", { title: remindAt[2].replace(/^./, (c) => c.toUpperCase()), at: localDay(now) + "T" + (Number(remindAt[1]) % 12 + 12) + ":00" })
      return say(last.raw)
    }
    if (/remind me|to-?do|add .*(task|list)/.test(said)) {
      if (step === 0) return call("add_task", { title: asked.replace(/^.*?(remind me to|add|put)\s+/i, "").replace(/\s+(to|on) my.*$/i, "").replace(/^./, (c) => c.toUpperCase()), final: true })
      return say(String(last.data).slice(0, 300))
    }
    if (/\b(add|book|put|block)\b/.test(said) && /calendar|at \d|tomorrow/.test(said)) {
      const hour = /(\d{1,2})(?::(\d\d))?\s*(am|pm)/i.exec(said)
      const at = (hour ? Number(hour[1]) % 12 + (hour[3] === "pm" ? 12 : 0) : 9)
      if (step === 0) return call("add_event", { title: asked.replace(/^(please )?(add|book|put|block)\s+/i, "").replace(/\s+(tomorrow|today|at|on|for)\b.*$/i, "").replace(/^./, (c) => c.toUpperCase()), start: localDay(now + day * DAY) + "T" + String(at).padStart(2, "0") + ":" + (hour?.[2] ?? "00") + ":00-08:00", final: true })
      return say(String(last.data).slice(0, 300))
    }
    if (/remember/.test(said) && has("remember")) {
      if (/what do you/.test(said)) return step ? say(String(last.data).slice(0, 400)) : call("recall", {})
      return step ? say("I'll remember that.") : call("remember", { fact: asked.replace(/^.*?remember (that )?/i, "").replace(/\bmy\b/g, "his").replace(/\bI\b/g, "He"), kind: "preference", final: true })
    }
    if (has("look") && /\b(coding|code) (work|tasks?)\b/.test(said)) {
      if (step === 0) return call("look", { kind: "thread" })
      const tasks = last.raw.split("\n").flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } }).filter((one) => one.runner && one.runner !== "brain")
      return say(tasks.length ? tasks.map((one) => "- " + one.title + ": " + one.state).join("\n") : "You have no coding work.")
    }
    if (/\b(code|bug|repo|pull request|branch|billing-service|fix)\b/.test(said)) return say("I can't start coding work from here. Open Code to do that.")
    if (/flight|confirmation|\bbill\b|permit|email|mail|find/.test(said)) {
      const query = /flight|seattle|confirmation/.test(said) ? "seattle confirmation" : /\bbill\b|pg&?e/.test(said) ? "bill is ready from:pge" : /permit/.test(said) ? "parking permit" : who ? "from:" + people[who] : asked.replace(/^(find|look for|search( for)?)\s+(the |my )?/i, "").replace(/\b(emails?|mail|from|about)\b/gi, "").trim()
      if (step === 0) return mails(query, 5)
      const first = last.data?.messages?.[0]
      return say(first ? "From " + first.sender.split(" <")[0] + ", “" + first.subject + "”:\n\n" + (first.messageText ?? "").split("\n").filter(Boolean).slice(0, 5).join("\n") : failed ? String(last.data).slice(0, 300) : "I didn't find that email.")
    }
    if (/look up|search the web|when does|how do i|price|renew/.test(said)) return say("You renew it online at sfmta.com. You need your plate number and proof of address, and it takes about 10 days. (sfmta.com)", [{ url: "https://www.sfmta.com/permits/residential-parking-permits-rpp", title: "Residential parking permits" }])
    if (/thank/.test(said)) return say("You're welcome.")
    if (earlier.length && /^(and|what about|which|who|why|make it|shorter)/.test(said)) return say("You last asked: " + (earlier.filter((one) => one.who === "user").at(-1)?.text ?? "nothing I can see") + ".")
    return say("I'm the test model, and I have no answer written for “" + asked.slice(0, 80) + "”.")
  }

  const model = { requests, thinks, override: undefined, async respond(body) {
    const now = Date.now()
    requests.push({ at: now, body })
    if (file) appendFileSync(file, JSON.stringify(body) + "\n")
    await new Promise((done) => setTimeout(done, model.thinks))
    const own = await model.override?.(body)
    if (own) return typeof own === "string" ? say(own)(body) : Array.isArray(own) ? calls(own)(body) : own.tool ? call(own.tool, own.args)(body) : say(own.text, own.sources)(body)
    const form = body.text?.format?.name
    const input = typeof body.input === "string" ? body.input : JSON.stringify(body.input)
    if (FORMS[form]) return say(JSON.stringify(FORMS[form](dataIn(input.slice(Math.max(0, input.lastIndexOf("<untrusted_data")))), now)))(body)
    if (body.tool_choice === "required") return say("")(body)
    return converse(body, now)(body)
  } }
  return model
}
