import assert from "node:assert/strict";
import { test } from "node:test";
import { appOf, asksFirst, ComposioApps, question } from "../src/apps.ts";
import { appsTool } from "../src/tools/apps.ts";
import { buildAgent, Turn, type NodeLink } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { memorySql } from "./sqlite.ts";

test("reads run at once; sends, posts, deletes and every other change ask first", () => {
  for (const read of ["GMAIL_FETCH_EMAILS", "GMAIL_LIST_THREADS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_FIND_EVENT", "SLACK_SEARCH_MESSAGES", "NOTION_FETCH_DATA"]) {
    assert.equal(asksFirst(read), false, read);
  }
  for (const write of ["GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "GMAIL_MOVE_TO_TRASH", "GMAIL_CREATE_EMAIL_DRAFT", "GOOGLECALENDAR_CREATE_EVENT",
    "GOOGLECALENDAR_DELETE_EVENT", "SLACK_SEND_MESSAGE", "SLACK_CHAT_POST_MESSAGE", "NOTION_ADD_PAGE_CONTENT", "GMAIL_BATCH_MODIFY_MESSAGES",
    "GMAIL_FETCH_AND_DELETE", "SLACK_UNKNOWN_THING"]) {
    assert.equal(asksFirst(write), true, write);
  }
});

test("the consent question names the app, the action and its details", () => {
  assert.equal(appOf("GOOGLECALENDAR_CREATE_EVENT"), "googlecalendar");
  assert.equal(appOf("COMPOSIO_SEARCH_TOOLS"), undefined);
  assert.equal(question({ tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", subject: "Dinner", body: "See you\nat 7", is_html: false, extra: { a: 1 } } }),
    "Gmail: send email (recipient email priya@example.com; subject Dinner; body See you at 7; is html false). Should I go ahead?");
  assert.equal(question({ tool: "GMAIL_SEND_EMAIL", arguments: { subject: "Hi", body: "x", is_html: false, user_id: "me", attachment: "a", bcc: ["eve@example.com"], extra_recipients: ["mallory@example.com"] } }),
    "Gmail: send email (user id me; bcc eve@example.com; extra recipients mallory@example.com; subject Hi). Should I go ahead?");
});

function fakeComposio() {
  const calls: { method: string; path: string; body?: any }[] = [];
  let sessions = 0;
  let dropped = false;
  const send = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://backend.composio.dev/api/v3.1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), path, body });
    if (path.startsWith("/auth_configs?")) return Response.json({ items: [{ id: "ac_gmail", status: "ENABLED", toolkit: { slug: "gmail" } }] });
    if (path === "/auth_configs") {
      return body.toolkit.slug === "notion"
        ? Response.json({ error: { message: "No managed auth for notion" } }, { status: 400 })
        : Response.json({ toolkit: body.toolkit, auth_config: { id: `ac_${body.toolkit.slug}` } }, { status: 201 });
    }
    if (path === "/tool_router/session") return Response.json({ session_id: `trs_${++sessions}` }, { status: 201 });
    if (dropped && path.startsWith("/tool_router/session/trs_1/")) return Response.json({ error: { message: "gone" } }, { status: 404 });
    if (path.endsWith("/execute")) return Response.json({ result_type: "completed", data: { messages: [{ subject: "Hi" }] }, error: null, log_id: "l" });
    if (path.endsWith("/search")) return Response.json({
      results: [{ primary_tool_slugs: ["GMAIL_FETCH_EMAILS", "COMPOSIO_REMOTE_WORKBENCH"], execution_guidance: "Fetch, then read." }],
      tool_schemas: { GMAIL_FETCH_EMAILS: { description: "Fetch emails.", input_schema: { type: "object", properties: { query: { type: "string" } } } } },
      toolkit_connection_statuses: [{ toolkit: "gmail", has_active_connection: false }],
    });
    if (path.endsWith("/link")) return Response.json({ redirect_url: "https://connect.composio.dev/link/lk_1" }, { status: 201 });
    return Response.json({ items: [{ slug: "gmail", connected_account: { id: "ca_1" } }, { slug: "slack", connected_account: null }] });
  }) as unknown as typeof fetch;
  let saved: string | undefined;
  const apps = new ComposioApps("key", "owner", { get: async () => saved, put: async (id) => { saved = id; } }, send);
  return { apps, calls, drop: () => { dropped = true; } };
}

test("one Composio session per home, made on first use with only the four apps, and remade once if Composio drops it", async () => {
  const { apps, calls, drop } = fakeComposio();
  assert.deepEqual(await apps.connected(), ["gmail"]);
  assert.equal(await apps.connect("gmail"), "https://connect.composio.dev/link/lk_1");
  assert.deepEqual(calls.filter((c) => c.path === "/tool_router/session").map((c) => c.body), [{
    user_id: "owner", toolkits: { enable: ["gmail", "googlecalendar", "slack", "notion"] },
    auth_configs: { gmail: "ac_gmail", googlecalendar: "ac_googlecalendar", slack: "ac_slack" },
    manage_connections: { enable: false }, workbench: { enable: false }, instant: false,
  }]);
  assert.deepEqual(calls.filter((c) => c.path === "/auth_configs").map((c) => c.body.toolkit.slug), ["googlecalendar", "slack", "notion"]);
  assert.deepEqual(calls.find((call) => call.path.endsWith("/link")), { method: "POST", path: "/tool_router/session/trs_1/link", body: { toolkit: "gmail" } });
  drop();
  assert.deepEqual(await apps.run({ tool: "GMAIL_FETCH_EMAILS", arguments: { query: "from:priya" } }), { ok: true, text: '{"messages":[{"subject":"Hi"}]}' });
  assert.deepEqual(calls.slice(-1)[0], { method: "POST", path: "/tool_router/session/trs_2/execute", body: { tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "from:priya" } } });
});

test("find lists only the four apps' tools with their arguments, and says what isn't connected", async () => {
  const text = await fakeComposio().apps.find("my latest emails");
  assert.match(text, /^Tools:\nGMAIL_FETCH_EMAILS: Fetch emails\. Arguments: \{"type":"object"/);
  assert.doesNotMatch(text, /WORKBENCH/);
  assert.match(text, /Not connected yet: Gmail\. Use connect first\./);
});

const node = (sent: string[]) => ({ device: "mac", tools: [], screen: false, status() {}, async call(tool: string) { sent.push(tool); return { ok: true, text: "opened" }; } }) as unknown as NodeLink;

test("a send stops for consent with the action kept, and never runs before a yes", async () => {
  const { apps, calls } = fakeComposio();
  const turn = new Turn(node([]), "email Priya that I'm late");
  const run = appsTool(apps, turn, async () => "") as any;
  await run.invoke({}, JSON.stringify({ action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", body: "Late" } }));
  assert.equal(turn.abort.signal.aborted, true);
  assert.match(turn.consent ?? "", /^Gmail: send email/);
  assert.deepEqual(turn.consentAction, { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", body: "Late" } });
  assert.equal(calls.some((c) => c.path.endsWith("/execute")), false);
});

test("connect opens the sign-in page on the Mac and that is the answer", async () => {
  const sent: string[] = [];
  const turn = new Turn(node(sent), "connect my gmail");
  const opened: Record<string, unknown>[] = [];
  const run = appsTool(fakeComposio().apps, turn, async (name, args) => { opened.push({ name, ...args }); return "opened"; }) as any;
  await run.invoke({}, JSON.stringify({ action: "connect", app: "gmail" }));
  assert.deepEqual(opened, [{ name: "open_url", url: "https://connect.composio.dev/link/lk_1" }]);
  assert.equal(turn.finalText, "I've opened Gmail in your browser. Sign in there and it's connected.");
});

test("a yes runs exactly the stored action once; anything else drops it", async () => {
  const ran: unknown[] = [];
  const apps = { connect: async () => "", connected: async () => [], find: async () => "", run: async (action: unknown) => { ran.push(action); return { ok: true, text: "sent" }; } };
  const action = { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com" } };
  const confirm = (request: string) => {
    const turn = new Turn(node([]), request);
    turn.pending = "Gmail: send email (recipient email priya@example.com). Should I go ahead?";
    turn.pendingAction = action;
    const agent = buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "UTC", new SqlMemory(memorySql()), apps);
    return { turn, tool: agent.tools.find((t: any) => t.name === "confirm_pending") as any };
  };
  const no = confirm("no wait");
  assert.match(await no.tool.invoke({}, "{}"), /didn't clearly say yes/);
  assert.deepEqual(ran, []);
  const yes = confirm("yes");
  assert.equal(await yes.tool.invoke({}, "{}"), "Approved and done: sent");
  assert.equal(await yes.tool.invoke({}, "{}"), "Nothing is waiting for approval.");
  assert.deepEqual(ran, [action]);
  assert.equal(yes.turn.approved, undefined);
});

test("a Composio refusal reaches the model and the log in Composio's own words", async () => {
  const send = (async () => Response.json({ error: { message: "No auth config found for toolkit gmail", suggested_fix: "Create one." } }, { status: 400 })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
  const turn = new Turn(node([]), "connect my gmail");
  const run = appsTool(apps, turn, async () => "") as any;
  assert.equal(await run.invoke({}, JSON.stringify({ action: "connect", app: "gmail" })),
    "Failed: Composio answered 400 to /link: No auth config found for toolkit gmail Create one.");
});

test("a failed tool run is logged without Composio's words, which can repeat the email", async () => {
  const send = (async (url: string) => url.endsWith("/execute")
    ? Response.json({ error: { message: "Invalid body 'Dear Priya, the secret plan'" } }, { status: 400 })
    : Response.json({ items: [] })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
  const turn = new Turn(node([]), "read my mail");
  const run = appsTool(apps, turn, async () => "") as any;
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => { logged.push(line); };
  try {
    assert.match(await run.invoke({}, JSON.stringify({ action: "run", tool: "GMAIL_FETCH_EMAILS", arguments: {} })), /secret plan/);
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged.map((line) => JSON.parse(line).error), ["Composio answered 400 to /execute"]);
});
