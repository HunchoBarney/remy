import { type AccountRoute, type App, type AppAction, appRead, type Apps, type AppStatus, connectionKey, type Connection } from "../apps.ts";
import type { Agent, ToolGroup } from "../core-contract.ts";
import { type HisDrafts, unseen } from "../mail-read.ts";

/** What grants need from the home's apps (ComposioApps). */
export interface HomeApps extends Apps {
  execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: AccountRoute): Promise<unknown>;
  list(mode: "accounts"): Promise<AppStatus[]>;
  activeAccounts(signal?: AbortSignal): Promise<AccountRoute[]>;
}

const GROUPS: Record<string, ToolGroup> = { gmail: "mail", outlook: "mail", googlecalendar: "calendar", todoist: "tasks", googletasks: "tasks", asana: "tasks" };
const appOf = (tool: string) => tool.split("_")[0].toLowerCase();
/** Outlook is a mailbox and a calendar in one app. */
const groupOf = (app: string, tool = "") => (app === "outlook" && /CALENDAR|EVENT|MEETING/.test(tool) ? "calendar" : GROUPS[app] ?? "apps");

export const may = (agent: Agent, group: ToolGroup) => agent.tools === "all" || agent.tools.includes(group);
/** Whether `other` may use nothing that `agent` may not. Only then does `agent` give it work or read its threads. */
export function covers(agent: Agent, other: Agent): boolean {
  if (agent.id === other.id || agent.kind === "remy") return true;
  const { connections, glance } = agent;
  return other.kind !== "remy" && (!glance || Boolean(other.glance) || !(may(other, "tasks") || may(other, "calendar")))
    && (agent.tools === "all" || (other.tools !== "all" && other.tools.every((group) => may(agent, group) || (may(agent, "app") && (group === "agents" || group === "issues")))))
    && (connections === "all" || (other.connections !== "all" && other.connections.every(({ app, key, access }) =>
      connections.some((grant) => grant.app === app && (!grant.key || grant.key === key) && (access === "read" || grant.access === "write")))));
}
export const usesApps = (agent: Agent) => (["mail", "calendar", "tasks", "apps"] as const).some((group) => may(agent, group)) && (agent.connections === "all" || agent.connections.length > 0);

export const draftRedirect = (tool: string) => /^GMAIL_(?:CREATE|UPDATE|EDIT|SAVE|PATCH|MODIFY)_(?:EMAIL_)?DRAFT(?:_|$)/i.test(tool.trim())
  ? "Use the Gmail tool's draft action instead, so he can check the mailbox and recipients. If it's unavailable, give him the words instead." : undefined;

/**
 * The home's connected apps as one agent may use them: only the apps, accounts and kinds of change he gave it. Every
 * call is checked when it runs, so taking an account away works at once, even for something he already said yes to.
 */
export class GrantedApps implements Apps {
  constructor(private readonly apps: HomeApps, private readonly agent: Agent, private readonly readOnly = false, private readonly drafts?: (thread: string, account?: string) => HisDrafts) {}

  /** Why this agent may not run `tool`, or undefined when it may. */
  private refusal(tool: string, args: Record<string, unknown>): string | undefined {
    const { agent } = this;
    const app = appOf(tool);
    if (this.readOnly && !appRead(tool, args)) return "This work is read only, so it can't change anything.";
    if (!may(agent, groupOf(app, tool)) || (agent.connections !== "all" && !agent.connections.some((grant) => grant.app === app))) return `${agent.name} isn't allowed to use that app. He can change that in its settings.`;
    if (agent.connections !== "all" && !appRead(tool, args) && !agent.connections.some((grant) => grant.app === app && grant.access === "write")) return `${agent.name} may only read there. He can change that in its settings.`;
    return draftRedirect(tool);
  }

  /** The account to use: the one named, or the first this agent has. Undefined is the app's usual one. Throws when it may not run `tool` at all. */
  async route(tool: string, args: Record<string, unknown>, account?: string): Promise<AccountRoute | undefined> {
    const refused = this.refusal(tool, args);
    if (refused) throw Object.assign(new Error(refused), { name: "AppError" });
    const { apps, agent } = this;
    const app = appOf(tool);
    const read = appRead(tool, args);
    const grants = agent.connections === "all" ? [] : agent.connections.filter((grant) => grant.app === app && (read || grant.access === "write"));
    const keys = agent.connections === "all" || grants.some((grant) => !grant.key) ? undefined : grants.map((grant) => grant.key!);
    if (!keys && !account) return undefined;
    const active = await Promise.all((await apps.activeAccounts()).filter((route) => route.app === app).map(async (route) => ({ route, key: await connectionKey(app, route.id) })));
    const allowed = active.filter(({ key }) => !keys || keys.includes(key));
    if (!account) {
      if (!allowed.length) throw new Error("The account this agent may use isn't connected any more.");
      return allowed[0].route;
    }
    const wanted = account.trim().toLowerCase();
    const names = new Map((await apps.list("accounts")).find(({ slug }) => slug === app)?.accounts?.map(({ key, account }) => [key, account?.toLowerCase()]));
    const found = allowed.filter(({ key }) => key === account || names.get(key) === wanted);
    if (found.length !== 1) throw new Error(`That account isn't one ${agent.name} may use there.`);
    return found[0].route;
  }

  async connect(): Promise<Connection> { return { refused: "Connect the app in Settings.", reason: "unknown" }; }

  async connected(): Promise<App[]> {
    const { agent } = this;
    const listed = await this.apps.list("accounts");
    return listed.flatMap(({ slug, name, status, accounts = [] }) => {
      if (status !== "connected" || !(may(agent, groupOf(slug)) || (slug === "outlook" && may(agent, "calendar")))) return [];
      const grants = agent.connections === "all" ? undefined : agent.connections.filter((grant) => grant.app === slug);
      if (grants && !grants.length) return [];
      const keys = grants && !grants.some((grant) => !grant.key) ? grants.map((grant) => grant.key) : undefined;
      const labels = accounts.flatMap(({ key, account, status }) => (status === "connected" && account && (!keys || keys.includes(key)) ? [account] : []));
      return [{ slug, name: `${name}${labels.length ? ` (${labels.join(", ")})` : ""}${grants && !grants.some((grant) => grant.access === "write") ? ", read only" : ""}` }];
    });
  }

  async find(task: string): Promise<string> {
    const found = await this.apps.find(task);
    return found.split("\n").filter((line) => {
      const tool = /^([A-Z0-9]+_[A-Z0-9_]+): /.exec(line)?.[1];
      return !tool || !this.refusal(tool, {});
    }).join("\n");
  }

  appOf(tool: string): Promise<App | undefined> { return this.apps.appOf(tool); }

  async run(action: AppAction, signal?: AbortSignal) {
    const refused = this.refusal(action.tool, action.arguments);
    if (refused) return { ok: false, text: refused };
    const account = action.account ? await this.route(action.tool, action.arguments, await connectionKey(action.account.app, action.account.id)) : await this.route(action.tool, action.arguments);
    const unsent = action.tool === "GMAIL_REPLY_TO_THREAD" ? await unseen((tool, args, signal) => this.apps.execute(tool, args, signal, account), String(action.arguments.thread_id), action.seen, signal, undefined, this.drafts?.(String(action.arguments.thread_id), account?.id)) : undefined;
    if (unsent) return { ok: false, text: unsent.text, unsent: unsent.text };
    return this.apps.run({ tool: action.tool, arguments: action.arguments, ...(account ? { account } : {}) }, signal);
  }

  async execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.apps.execute(tool, args, signal, await this.route(tool, args));
  }

  async connectedAccount(slug: string): Promise<string | undefined> {
    return (await this.route(`${slug.toUpperCase()}_GET`, {}))?.id;
  }
}
