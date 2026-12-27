/** One message in a stand-in Gmail account, as a person would describe it. */
export interface FakeMail { /** Asking for it whole answers without it. */ whole?: false;
  id: string; thread?: string; from: string; to?: string; subject: string; text: string; at: number;
  labels: string[]; headers?: { name: string; value: string }[];
}

const DAY = 86_400_000;

/** Whether a message matches a Gmail search: terms, "-", (all of), {any of}, and the operators Remy uses. */
export function gmailMatches(query: string, mail: FakeMail, now: number): boolean {
  const tokens = query.match(/[-]?[({]|[)}]|-?[\w]+:"[^"]*"|[^\s(){}]+/g) ?? [];
  const labels = new Set(mail.labels);
  const term = (token: string): boolean => {
    const [, op, raw] = /^(\w+):(.*)$/.exec(token) ?? [];
    const value = raw?.replace(/"/g, "").toLowerCase() ?? "";
    const text = mail.subject.toLowerCase();
    switch (op) {
      case "in": return value === "chats" ? false : labels.has(value.toUpperCase());
      case "is": return labels.has(value.toUpperCase());
      case "category": return value === "primary"
        ? labels.has("INBOX") && !mail.labels.some((label) => label.startsWith("CATEGORY_") && label !== "CATEGORY_PERSONAL")
        : labels.has("CATEGORY_" + value.toUpperCase());
      case "newer_than": return mail.at >= now - Number.parseInt(value, 10) * DAY;
      case "after": return mail.at >= Number(value) * 1000;
      case "before": return mail.at < Number(value) * 1000;
      case "from": return value === "me" ? labels.has("SENT") : mail.from.toLowerCase().includes(value);
      case "to": return value === "me" ? !labels.has("SENT") : (mail.to ?? "").toLowerCase().includes(value);
      case "subject": return text.includes(value);
      default: return [text, mail.text.toLowerCase(), mail.from.toLowerCase()].some((part) => part.includes(token.toLowerCase()));
    }
  };
  let at = 0;
  const group = (close: string | undefined, any: boolean): boolean => {
    const found: boolean[] = [];
    while (at < tokens.length && tokens[at] !== close) {
      const token = tokens[at++];
      const not = token.startsWith("-");
      const bare = not ? token.slice(1) : token;
      const hit = bare === "(" ? group(")", false) : bare === "{" ? group("}", true) : term(bare);
      found.push(hit !== not);
    }
    at++;
    return any ? found.some(Boolean) : found.every(Boolean);
  };
  return group(undefined, false);
}

export interface FakeAccount { app: string; id: string; name?: string; mail?: FakeMail[]; delay?: number; fail?: number; status?: string; /** Only looks for new ids answer. */ reads?: false; tools?: Record<string, unknown> }

const wait = (ms: number, signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/** A stand-in for Composio's API, with several accounts, each as slow or as broken as asked. Nothing here reaches the network. */
export function fakeComposio(accounts: FakeAccount[], user = "owner") {
  const calls: { tool: string; account?: string; arguments: any }[] = [];
  const row = (account: FakeAccount) => ({ id: account.id, user_id: user, status: account.status ?? "ACTIVE", toolkit: { slug: account.app },
    ...(account.name ? { state: { val: { displayName: account.name } } } : {}) });
  const gmail = (account: FakeAccount, tool: string, args: any) => {
    /** Unless a test says, he wrote to whoever else is in the conversation. */
    const sentTo = (mail: FakeMail) => account.mail?.find((one) => (one.thread ?? one.id) === mail.thread && !one.labels.includes("SENT"))?.from;
    const shape = (mail: FakeMail, whole = true) => ({ messageId: mail.id, threadId: mail.thread ?? mail.id, sender: mail.from, to: mail.to ?? (mail.labels.includes("SENT") && sentTo(mail) || "me@example.test"), subject: mail.subject,
      ...(whole ? { messageText: mail.text } : {}), preview: { subject: mail.subject, body: mail.text.slice(0, 200) }, labelIds: mail.labels, messageTimestamp: new Date(mail.at).toISOString(), attachmentList: [] });
    const all = [...account.mail ?? []].sort((a, b) => b.at - a.at);
    if (tool === "GMAIL_FETCH_EMAILS") {
      const found = all.filter((mail) => gmailMatches(String(args.query ?? ""), mail, Date.now()));
      const from = Number(args.page_token ?? 0);
      const next = from + Number(args.max_results ?? 10);
      return { messages: found.slice(from, next).map((mail) => shape(mail, args.verbose !== false)), resultSizeEstimate: found.length, ...(next < found.length ? { nextPageToken: String(next) } : {}) };
    }
    const mail = all.find((one) => one.id === args.message_id);
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && mail) {
      if (mail.whole === false && args.format === "full") return {};
      const message = shape(mail);
      return { ...message, payload: { headers: [{ name: "From", value: mail.from }, ...(mail.labels.includes("SENT") ? [{ name: "To", value: message.to }] : []), ...mail.headers ?? []] } };
    }
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return { messages: all.filter((one) => (one.thread ?? one.id) === args.thread_id).map((mail) => shape(mail)) };
    return {};
  };
  const send = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "backend.composio.dev") throw new Error("A test reached for " + url.host);
    const path = url.pathname.replace("/api/v3.1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/connected_accounts") {
      const id = url.searchParams.get("connected_account_ids");
      return Response.json({ items: accounts.filter((account) => !id || account.id === id).map(row) });
    }
    if (path === "/tool_router/session") {
      const pinned = Object.values(body.connected_accounts ?? {}).flat()[0];
      return Response.json({ session_id: pinned ? "trs_" + pinned : "trs_all" }, { status: 201 });
    }
    if (path.endsWith("/toolkits")) {
      return Response.json({ items: [...new Map(accounts.map((account) => [account.app, account])).values()]
        .map(({ app, id }) => ({ slug: app, name: app[0].toUpperCase() + app.slice(1), connected_account: { id } })) });
    }
    if (path.endsWith("/execute")) {
      const pinned = path.split("/")[3].replace("trs_", "");
      const account = accounts.find(({ id, app }) => id === pinned || (pinned === "all" && String(body.tool_slug).startsWith(app.toUpperCase())));
      calls.push({ tool: body.tool_slug, account: account?.id, arguments: body.arguments });
      if (!account) return Response.json({ error: { message: "no account" } }, { status: 404 });
      if (account.delay) await wait(account.delay, init.signal);
      if (account.fail) return Response.json({ error: { message: "stand-in failure" } }, { status: account.fail });
      if (account.reads === false && !body.arguments?.ids_only) return Response.json({ error: { message: "stand-in failure" } }, { status: 503 });
      const set = account.tools?.[body.tool_slug];
      const data = set !== undefined ? (typeof set === "function" ? set(body.arguments) : set)
        : account.app === "gmail" ? gmail(account, body.tool_slug, body.arguments) : { items: [], issues: [], user: { id: "me" }, messages: { matches: [] }, data: { user_id: "me" } };
      return Response.json({ result_type: "completed", data });
    }
    return Response.json({ error: { message: "unexpected " + path } }, { status: 500 });
  }) as unknown as typeof fetch;
  return { send, calls, accounts };
}
