import assert from "node:assert/strict";
import { test } from "node:test";
import { lab, last, say, use } from "./agent-lab.ts";

const reply = (data: unknown) => Promise.resolve(Response.json({ result_type: "completed", data: { data, successful: true } }));
const day = 24 * 60 * 60 * 1000;

for (const what of ["reply", "accept"] as const) {
  test(what === "reply" ? "a reply Remy sends after his yes stops that email waiting in every window" : "an invite Remy accepts after his yes leaves every window's feed", async (t) => {
    const action = what === "reply"
      ? { tool: "GMAIL_REPLY_TO_THREAD", arguments: { thread_id: "18t", recipient_email: "priya@acme.example", message_body: "Friday works." } }
      : { tool: "GOOGLECALENDAR_PATCH_EVENT", arguments: { calendar_id: "primary", event_id: "ev1", rsvp_response: "accepted" } };
    const it = lab(t, (ask) => /He said yes/.test(last(ask.input)) ? say("Done.") : ask.all.includes("He has been asked") ? say("Waiting.") : use("apps", { action: "run", ...action }), { MAIL_VIEW: "on" });
    const mail = { messageId: "18a", threadId: "18t", sender: "Priya <priya@acme.example>", to: "me@home.com", subject: "Friday?", labelIds: ["INBOX"], messageText: "Does Friday work for you?", messageTimestamp: new Date(Date.now() - day).toISOString() };
    const sent = { ...mail, messageId: "18b", sender: "me@home.com", to: "priya@acme.example", labelIds: ["SENT"], messageText: "Friday works.", messageTimestamp: new Date().toISOString() };
    const at = new Date(Date.now() + day).toISOString();
    const invite = (responseStatus: string) => ({ id: "ev1", summary: "Vendor demo", start: { dateTime: at }, end: { dateTime: at }, organizer: { email: "lee@acme.example" }, attendees: [{ email: "me@home.com", self: true, responseStatus }] });
    let done = false;
    it.onApp((tool) => {
      if (tool === action.tool) done = true;
      if (tool === "GMAIL_FETCH_EMAILS") return reply({ messages: done && what === "reply" ? [mail, sent] : [mail] });
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return reply({ messages: [mail] });
      if (tool === "GOOGLECALENDAR_EVENTS_LIST") return reply({ items: [invite(done && what === "accept" ? "accepted" : "needsAction")] });
      return reply({});
    });
    const window = await it.open();
    const feed = () => window.sent.findLast((message: any) => message.type === "feed" && message.items);
    const waits = () => what === "reply"
      ? feed()?.mail?.some((row: any) => row.title === "Friday?" && !row.answered)
      : feed()?.items.some((item: any) => item.kind === "invite");
    await it.home.webSocketMessage(window, JSON.stringify({ type: "feed.get", id: "1", mail: true }));
    await it.until(waits, "it to wait for him");
    for (let read = 0; read !== it.ran.length;) {
      read = it.ran.length;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await it.change({ op: "thread.create", agent: "remy", text: "Answer it" });
    const [request] = await it.asked();
    assert.ok(waits());
    const from = window.sent.length;
    await it.change({ op: "request.answer", request: request.id, yes: true });
    await it.until(() => done && !waits(), "it to stop waiting");
    if (what === "accept") await it.until(() => window.sent.slice(from).some((message: any) => message.type === "calendar"), "his calendar to follow");
  });
}
