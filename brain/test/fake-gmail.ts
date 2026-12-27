/** A stand-in for Composio with Gmail behind it: accounts, sessions, and mailboxes that keep state, answer slowly or fail. Every address is invented. */

export interface FakeMessage {
  id: string; thread: string; from: string; to?: string; cc?: string; bcc?: string; replyTo?: string; subject: string; at: number; labels: string[];
  text?: string; html?: string; files?: { id: string; name: string; mime: string; size?: number; cid?: string; /** Its bytes, when Gmail puts them in the message itself. */ data?: string }[]; /** The text exactly as sent, in its own charset. */ bytes?: Uint8Array; charset?: string; headers?: Record<string, string>;
}
type Args = Record<string, any>;
export type Fault = { status: number } | "hang" | "refused" | "lost";

const base64url = (value: string) => Buffer.from(value, "utf8").toString("base64url");

export class FakeMailbox {
  readonly messages: FakeMessage[] = [];
  readonly drafts = new Map<string, string>();
  readonly labels = [{ id: "INBOX", name: "INBOX", type: "system" }, { id: "SENT", name: "SENT", type: "system" }, { id: "UNREAD", name: "UNREAD", type: "system" },
    { id: "Label_1", name: "Work/Clients", type: "user" }];
  signature = "";
  /** Whether a conversation's messages come with their MIME parts, or only the text Composio wrote for them. */
  whole = true;
  private made = 0;

  constructor(readonly address: string, readonly name = "Kay") {}

  add(message: Partial<FakeMessage> & { from: string }): FakeMessage {
    const id = message.id ?? `m${++this.made}`;
    const full = { id, thread: id, subject: "Hello", at: Date.UTC(2026, 10, 20, 12, this.made), labels: ["INBOX"], to: this.address, text: "Hi", ...message };
    this.messages.push(full);
    return full;
  }

  get(id: string) { return this.messages.find((one) => one.id === id); }
  thread(id: string) { return this.messages.filter((one) => one.thread === id); }

  private raw(one: FakeMessage, parts: boolean) {
    const headers = Object.entries({ From: one.from, To: one.to, Cc: one.cc, Bcc: one.bcc, "Reply-To": one.replyTo, Subject: one.subject, ...one.headers })
      .flatMap(([name, value]) => value === undefined ? [] : [{ name, value }]);
    return {
      messageId: one.id, threadId: one.thread, sender: one.from, to: one.to ?? "", subject: one.subject, labelIds: [...one.labels],
      messageTimestamp: new Date(one.at).toISOString(), messageText: one.text ?? one.html ?? "", preview: { subject: one.subject, body: (one.text ?? "").slice(0, 100) },
      attachmentList: (one.files ?? []).filter((file) => !file.cid).map((file) => ({ attachmentId: file.id, filename: file.name, mimeType: file.mime })),
      payload: parts ? { mimeType: "multipart/mixed", headers, parts: [
        { mimeType: "multipart/alternative", parts: [
          ...(one.text !== undefined ? [{ mimeType: "text/plain", filename: "", body: { data: one.bytes ? Buffer.from(one.bytes).toString("base64url") : base64url(one.text) },
            ...(one.charset !== undefined ? { headers: [{ name: "Content-Type", value: `text/plain; charset="${one.charset}"; format=flowed` }] } : {}) }] : []),
          ...(one.html !== undefined ? [{ mimeType: "text/html", filename: "", body: { data: base64url(one.html) } }] : []),
        ] },
        ...(one.files ?? []).map((file) => ({ mimeType: file.mime, filename: file.name, body: file.data !== undefined ? { data: base64url(file.data), size: file.data.length } : { attachmentId: file.id, size: file.size ?? 10 },
          headers: file.cid ? [{ name: "Content-ID", value: `<${file.cid}>` }, { name: "Content-Disposition", value: "inline" }] : [] })),
      ] } : {},
    };
  }

  private matches(one: FakeMessage, query: string): boolean {
    return query.split(/\s+/).filter(Boolean).every((term) => {
      if (term.startsWith("-")) return !this.matches(one, term.slice(1));
      const days = /^newer_than:(\d+)d$/.exec(term);
      if (days) return one.at >= Date.now() - Number(days[1]) * 86_400_000;
      const [, field, value] = /^(from|to|subject|in|is):(.+)$/.exec(term) ?? [];
      if (field === "from") return one.from.toLowerCase().includes(value.toLowerCase());
      if (field === "to") return (one.to ?? "").toLowerCase().includes(value.toLowerCase());
      if (field === "subject") return one.subject.toLowerCase().includes(value.toLowerCase());
      if (field) return one.labels.includes(value.toUpperCase());
      return `${one.subject} ${one.text ?? ""} ${one.from}`.toLowerCase().includes(term.toLowerCase());
    });
  }

  private relabel(ones: FakeMessage[], add: string[] = [], remove: string[] = []) {
    for (const one of ones) one.labels = [...new Set([...one.labels.filter((label) => !remove.includes(label)), ...add])];
  }

  private write(args: Args, labels: string[]): FakeMessage {
    const to = [args.recipient_email, ...(args.extra_recipients ?? [])].filter(Boolean).join(", ");
    return this.add({ from: `${this.name} <${this.address}>`, to, cc: args.cc?.join(", "), bcc: args.bcc?.join(", "), subject: args.subject ?? "", text: args.body ?? args.message_body ?? "",
      labels, at: Date.now(), ...(args.thread_id ? { thread: args.thread_id } : {}),
      ...(args.attachment ? { files: [args.attachment].flat().map((file: Args) => ({ id: file.s3key, name: file.name, mime: file.mimetype })) } : {}) });
  }

  run(tool: string, args: Args): unknown {
    switch (tool) {
      case "GMAIL_FETCH_EMAILS": {
        const found = this.messages.filter((one) => (args.label_ids ?? []).every((label: string) => one.labels.includes(label))
          && (args.include_spam_trash || !one.labels.some((label) => label === "SPAM" || label === "TRASH")) && this.matches(one, args.query ?? "")).sort((a, b) => b.at - a.at);
        const start = args.page_token ? Number(args.page_token) : 0;
        const next = start + args.max_results < found.length ? String(start + args.max_results) : "";
        return { messages: found.slice(start, start + args.max_results).map((one) => this.raw(one, false)), nextPageToken: next, resultSizeEstimate: found.length };
      }
      case "GMAIL_FETCH_MESSAGE_BY_THREAD_ID": return { messages: this.thread(args.thread_id).map((one) => this.raw(one, this.whole)).reverse() };
      case "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID": { const one = this.get(args.message_id); if (!one) throw { status: 404 }; return this.raw(one, true); }
      case "GMAIL_LIST_LABELS": return { labels: this.labels.map((label) => ({ ...label, ...(args.include_details ? { threadsUnread: this.messages.filter((one) => one.labels.includes(label.id) && one.labels.includes("UNREAD")).length } : {}) })) };
      case "GMAIL_LIST_SEND_AS": return { sendAs: [{ sendAsEmail: this.address, displayName: this.name, isPrimary: true, signature: this.signature }] };
      case "GMAIL_GET_PROFILE": return { emailAddress: this.address };
      case "GMAIL_LIST_DRAFTS": return { drafts: [...this.drafts].map(([id, message]) => ({ id, message: { id: message } })) };
      case "GMAIL_GET_ATTACHMENT": return { file: { name: args.file_name, mimetype: "application/pdf", s3url: `https://files.example.com/${args.attachment_id}` } };
      case "GMAIL_CREATE_LABEL": {
        const label = { id: "Label_" + (100 + ++this.made), name: args.name, type: "user" };
        this.labels.push(label);
        return label;
      }
      case "GMAIL_PATCH_LABEL":
      case "GMAIL_DELETE_LABEL": {
        const at = this.labels.findIndex((item) => item.id === args.label_id && item.type === "user");
        if (at < 0) throw { status: 404 };
        if (tool === "GMAIL_PATCH_LABEL") {
          this.labels[at].name = args.name;
          return this.labels[at];
        }
        this.labels.splice(at, 1);
        this.relabel(this.messages, [], [args.label_id]);
        return {};
      }
      case "GMAIL_MODIFY_THREAD_LABELS": {
        if (!this.thread(args.thread_id).length) throw { status: 404 };
        this.relabel(this.thread(args.thread_id), args.add_label_ids, args.remove_label_ids);
        return { id: args.thread_id };
      }
      case "GMAIL_MOVE_THREAD_TO_TRASH": this.relabel(this.thread(args.thread_id), ["TRASH"], ["INBOX"]); return { id: args.thread_id };
      case "GMAIL_UNTRASH_THREAD": this.relabel(this.thread(args.thread_id), [], ["TRASH"]); return { id: args.thread_id };
      case "GMAIL_SEND_EMAIL": { const one = this.write(args, ["SENT"]); return { id: one.id, threadId: one.thread, labelIds: one.labels }; }
      case "GMAIL_REPLY_TO_THREAD": {
        const one = this.write({ ...args, subject: `Re: ${this.thread(args.thread_id)[0]?.subject ?? ""}` }, ["SENT"]);
        return { id: one.id, threadId: one.thread, labelIds: one.labels };
      }
      case "GMAIL_FORWARD_MESSAGE": {
        const of = this.get(args.message_id);
        const one = this.write({ ...args, recipient_email: args.recipients?.join(", "), subject: `Fwd: ${of?.subject ?? ""}`, body: `${args.additional_text ?? ""}\n${of?.text ?? ""}` }, ["SENT"]);
        return { id: one.id, threadId: one.thread, labelIds: one.labels };
      }
      case "GMAIL_CREATE_EMAIL_DRAFT": { const one = this.write(args, ["DRAFT"]); const id = `r-${one.id}`; this.drafts.set(id, one.id); return { id, message: { id: one.id, threadId: one.thread } }; }
      case "GMAIL_UPDATE_DRAFT": {
        const old = this.get(this.drafts.get(args.draft_id) ?? "");
        if (!old) throw { status: 404 };
        this.messages.splice(this.messages.indexOf(old), 1);
        const one = this.write({ ...args, body: args.body ?? old.text }, ["DRAFT"]);
        if (!args.attachment) one.files = old.files;
        this.drafts.set(args.draft_id, one.id);
        return { id: args.draft_id, message: { id: one.id, threadId: one.thread } };
      }
      case "GMAIL_SEND_DRAFT": {
        const one = this.get(this.drafts.get(args.draft_id) ?? "");
        if (!one) throw { status: 404 };
        this.drafts.delete(args.draft_id);
        Object.assign(one, { labels: ["SENT"], at: Date.now() });
        return { id: one.id, threadId: one.thread, labelIds: one.labels };
      }
      case "GMAIL_DELETE_DRAFT": {
        const old = this.get(this.drafts.get(args.draft_id) ?? "");
        if (!old) throw { status: 404 };
        this.messages.splice(this.messages.indexOf(old), 1);
        this.drafts.delete(args.draft_id);
        return {};
      }
      default: throw new Error(`No stand-in for ${tool}`);
    }
  }
}

export class FakeComposio {
  readonly mailboxes = new Map<string, FakeMailbox>();
  readonly calls: { tool: string; args: Args; account: string }[] = [];
  readonly requests: string[] = [];
  private readonly sessions = new Map<string, string | undefined>();
  private made = 0;
  /** What goes wrong next: checked before each tool call. "lost" does the work and then drops the answer. */
  fault?: (tool: string, account: string, args: Args) => Fault | undefined;
  delay?: (tool: string, account: string) => Promise<void> | undefined;

  storage = "s3";
  refuseFiles?: number;

  constructor(readonly user = "owner") {}

  connect(id: string, mailbox: FakeMailbox): FakeMailbox {
    this.mailboxes.set(id, mailbox);
    return mailbox;
  }

  /** Composio forgets every session, as it does after a while. */
  expire() { this.sessions.clear(); }
  of(tool: string) { return this.calls.filter((call) => call.tool === tool); }

  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v3.1", "");
    this.requests.push(`${init?.method ?? "GET"} ${path.replace(/session\/[^/]+/, "session/*")}`);
    if (url.hostname === "files.example.com") return new Response(new Uint8Array([1, 2, 3]));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (path.startsWith("/tools/GMAIL_")) {
      const slug = path.slice("/tools/".length);
      const properties = slug === "GMAIL_CREATE_LABEL" ? { name: {} } : slug === "GMAIL_DELETE_LABEL" ? { label_id: {} } : { label_id: {}, name: {} };
      return Response.json({ slug, toolkit: { slug: "gmail" }, input_parameters: { properties } });
    }
    if (path === "/files/upload/request") {
      const { toolkit_slug, tool_slug, filename } = JSON.parse(String(init?.body));
      if (this.refuseFiles) return Response.json({ error: { message: "no" } }, { status: this.refuseFiles });
      return Response.json({ id: "f", key: `requests/${toolkit_slug}/${tool_slug}/${++this.made}-${filename}`, new_presigned_url: "https://files.example.com/put", metadata: { storage_backend: this.storage } });
    }
    if (path === "/connected_accounts") {
      return Response.json({ items: [...this.mailboxes.keys()].map((id) => ({ id, user_id: this.user, toolkit: { slug: "gmail" }, status: "ACTIVE" })), next_cursor: null });
    }
    if (path === "/tool_router/session") {
      const id = `s${++this.made}`;
      this.sessions.set(id, body.connected_accounts?.gmail?.[0]);
      return Response.json({ session_id: id });
    }
    const session = /^\/tool_router\/session\/([^/]+)\/execute$/.exec(path)?.[1];
    if (!session) return Response.json({ items: [] });
    if (!this.sessions.has(session)) return Response.json({ error: { message: "No such session" } }, { status: 404 });
    const account = this.sessions.get(session) ?? [...this.mailboxes.keys()][0] ?? "";
    const mailbox = this.mailboxes.get(account);
    const tool = String(body.tool_slug);
    this.calls.push({ tool, args: body.arguments, account });
    await this.delay?.(tool, account);
    const fault = this.fault?.(tool, account, body.arguments);
    if (fault === "hang") return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    if (fault === "refused") return Response.json({ result_type: "completed", data: { successful: false, error: "nope", data: {} } });
    if (fault && fault !== "lost") return Response.json({ error: { message: "secret words from Gmail" } }, { status: fault.status });
    if (!mailbox) return Response.json({ error: { message: "gone" } }, { status: 401 });
    try {
      const data = structuredClone(mailbox.run(tool, body.arguments));
      if (fault === "lost") throw new TypeError("connection lost");
      return Response.json({ result_type: "completed", data: { successful: true, data } });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status) return Response.json({ error: { message: "not found" } }, { status });
      throw error;
    }
  };
}
