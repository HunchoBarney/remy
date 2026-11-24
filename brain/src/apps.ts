/**
 * The person's cloud apps (Gmail, Google Calendar, Slack, Notion) through
 * Composio. Each home is one Composio user; Composio holds the OAuth tokens
 * and its hosted page does the sign-in. The brain keeps only the id of the
 * home's Composio session, and finds an app's tools when a request needs
 * them, so its own tool list stays small.
 */
export const APPS = { gmail: "Gmail", googlecalendar: "Google Calendar", slack: "Slack", notion: "Notion" } as const;
export type App = keyof typeof APPS;
export const isApp = (value: unknown): value is App => typeof value === "string" && value in APPS;

/** One app tool call, as the model asked for it. */
export interface AppAction { tool: string; arguments: Record<string, unknown> }

export interface Apps {
  /** The hosted sign-in page that connects `app` to this home. */
  connect(app: App): Promise<string>;
  /** The apps this home has connected. */
  connected(): Promise<App[]>;
  /** The tools that fit `task`, with their arguments, and which of their apps aren't connected yet. */
  find(task: string): Promise<string>;
  run(action: AppAction): Promise<{ ok: boolean; text: string }>;
}

const API = "https://backend.composio.dev/api/v3.1";

/** Composio's own words for a refusal, from its error body. */
async function failure(reply: Response): Promise<string> {
  const text = await reply.text().catch(() => "");
  try {
    const { error } = JSON.parse(text) as { error?: { message?: string; suggested_fix?: string } };
    return [error?.message, error?.suggested_fix].filter(Boolean).join(" ") || text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}
const MAX_RESULT = 8000;

/** The app a tool belongs to, by its slug's prefix (GMAIL_FETCH_EMAILS is Gmail's). */
export const appOf = (tool: string): App | undefined => (Object.keys(APPS) as App[]).find((app) => tool.startsWith(`${app.toUpperCase()}_`));

const READ = /_(FETCH|GET|LIST|SEARCH|FIND|READ|QUERY|RETRIEVE)(_|$)/;
const WRITE = /_(SEND|POST|REPLY|FORWARD|DELETE|TRASH|REMOVE|CREATE|UPDATE|PATCH|MODIFY|INSERT|ADD|MOVE|ARCHIVE|SHARE|INVITE|ACCEPT|DECLINE|CANCEL|UPLOAD|SET|PAY|DUPLICATE|RENAME|MARK|STAR|PIN|JOIN|LEAVE|KICK|CLEAR)(_|$)/;

/** Whether a tool must be approved first: everything that isn't plainly a read. */
export const asksFirst = (tool: string) => !READ.test(tool) || WRITE.test(tool);

/** Who an action reaches; these always appear in the question, however many other details it has. */
const RECIPIENT = /(^|_)(to|cc|bcc|recipients?|emails?|attendees?|channels?|users?|invitees?|members?)(_|$)/i;

/** The question Remy asks before running `action`, built from the action alone. */
export function question(action: AppAction): string {
  const app = appOf(action.tool);
  const what = action.tool.slice(app ? app.length + 1 : 0).toLowerCase().replaceAll("_", " ");
  const shown = Object.entries(action.arguments)
    .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value) || Array.isArray(value));
  const recipients = shown.filter(([key]) => RECIPIENT.test(key));
  const details = [...recipients, ...shown.filter(([key]) => !RECIPIENT.test(key)).slice(0, Math.max(0, 4 - recipients.length))]
    .map(([key, value]) => `${key.replaceAll("_", " ")} ${String(value).replace(/\s+/g, " ").slice(0, 80)}`);
  return `${app ? APPS[app] : "App"}: ${what}${details.length ? ` (${details.join("; ")})` : ""}. Should I go ahead?`;
}

export interface SessionStore { get(): Promise<string | undefined>; put(id: string | undefined): Promise<void> }

export class ComposioApps implements Apps {
  constructor(
    private readonly apiKey: string,
    private readonly user: string,
    private readonly store: SessionStore,
    private readonly send: typeof fetch = fetch,
  ) {}

  private request(method: string, path: string, body?: unknown): Promise<Response> {
    return this.send(`${API}${path}`, {
      method,
      headers: { "x-api-key": this.apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async session(): Promise<string> {
    const saved = await this.store.get();
    if (saved) return saved;
    const reply = await this.request("POST", "/tool_router/session", {
      user_id: this.user,
      toolkits: { enable: Object.keys(APPS) },
      manage_connections: { enable: false },
      workbench: { enable: false },
      instant: false,
    });
    if (!reply.ok) throw new Error(`Composio refused the session (${reply.status}): ${await failure(reply)}`);
    const { session_id } = (await reply.json()) as { session_id: string };
    await this.store.put(session_id);
    return session_id;
  }

  /** Calls the home's session, starting a new one once if Composio has dropped it. */
  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const reply = await this.request(method, `/tool_router/session/${await this.session()}${path}`, body);
      if ((reply.status === 404 || reply.status === 410) && attempt === 0) {
        await this.store.put(undefined);
        continue;
      }
      if (!reply.ok) throw new Error(`Composio answered ${reply.status} to ${path}: ${await failure(reply)}`);
      return (await reply.json().catch(() => ({}))) as T;
    }
  }

  async connect(app: App): Promise<string> {
    return (await this.call<{ redirect_url: string }>("POST", "/link", { toolkit: app })).redirect_url;
  }

  async connected(): Promise<App[]> {
    const { items } = await this.call<{ items: { slug: string; connected_account: unknown }[] }>("GET", "/toolkits?is_connected=true");
    return items.filter((item) => item.connected_account && isApp(item.slug)).map((item) => item.slug as App);
  }

  async find(task: string): Promise<string> {
    const found = await this.call<{
      results?: { primary_tool_slugs?: string[]; related_tool_slugs?: string[]; execution_guidance?: string }[];
      tool_schemas?: Record<string, { description?: string; input_schema?: unknown }>;
      toolkit_connection_statuses?: { toolkit: string; has_active_connection: boolean }[];
    }>("POST", "/search", { queries: [{ use_case: task }] });
    const result = found.results?.[0];
    const slugs = [...(result?.primary_tool_slugs ?? []), ...(result?.related_tool_slugs ?? [])].filter((slug) => appOf(slug)).slice(0, 5);
    const lines = slugs.map((slug) => {
      const schema = found.tool_schemas?.[slug];
      return `${slug}: ${(schema?.description ?? "").slice(0, 300)}${schema?.input_schema ? ` Arguments: ${JSON.stringify(schema.input_schema).slice(0, 1500)}` : ""}`;
    });
    const missing = (found.toolkit_connection_statuses ?? []).filter((status) => !status.has_active_connection && isApp(status.toolkit))
      .map((status) => APPS[status.toolkit as App]);
    return [
      lines.length ? `Tools:\n${lines.join("\n")}` : "No app tool fits that.",
      result?.execution_guidance ? `Guidance: ${result.execution_guidance.slice(0, 500)}` : "",
      missing.length ? `Not connected yet: ${missing.join(", ")}. Use connect first.` : "",
    ].filter(Boolean).join("\n");
  }

  async run(action: AppAction): Promise<{ ok: boolean; text: string }> {
    const done = await this.call<{ result_type: string; data?: unknown; error?: string | null; message?: string }>(
      "POST", "/execute", { tool_slug: action.tool, arguments: action.arguments });
    if (done.result_type === "completed") return { ok: true, text: JSON.stringify(done.data ?? {}).slice(0, MAX_RESULT) };
    return { ok: false, text: done.error ?? done.message ?? `The app answered ${done.result_type}.` };
  }
}
