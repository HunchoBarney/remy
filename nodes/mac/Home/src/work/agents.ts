import type { Agent as CoreAgent, ConnectionGrant, ToolGroup } from "../../../../../brain/src/core-contract"
import type { Access, AgentKind, Connection } from "./model"

/** What each kind of bot is given to work with. Its accounts are chosen separately. */
const tools: Record<Exclude<AgentKind, "lead">, ToolGroup[]> = {
  code: ["code", "issues", "web"], mail: ["mail", "memory", "web"], plan: ["calendar", "tasks", "mail", "memory"], research: ["web", "memory"], general: ["web", "memory", "tasks"],
}
export const toolsFor = (kind: AgentKind, connections: number): ToolGroup[] | "all" => kind === "lead" ? "all" : [...tools[kind], ...(connections ? ["apps" as const] : [])]

export function kindOf(agent: Pick<CoreAgent, "kind" | "tools" | "project">): AgentKind {
  if (agent.kind === "remy") return "lead"
  if (agent.tools === "all") return agent.project ? "code" : "general"
  const has = (tool: ToolGroup) => agent.tools.includes(tool)
  return has("code") ? "code" : has("calendar") ? "plan" : has("mail") ? "mail" : has("tasks") || !has("web") ? "general" : "research"
}
const roles: Record<AgentKind, string> = { lead: "Runs everything with you", code: "Codes", mail: "Handles mail", plan: "Keeps your day", research: "Finds things out", general: "Helps out" }
export const roleOf = (kind: AgentKind, project?: string) => roles[kind] + (project && kind !== "lead" ? " in " + project : "")

const covers = (grant: ConnectionGrant, c: Pick<Connection, "slug" | "account_key">) => grant.app === c.slug && (!grant.key || grant.key === c.account_key)
export function accessOf(grants: CoreAgent["connections"], connection: Connection): Access | undefined {
  if (grants === "all") return "act"
  const found = grants.filter((g) => covers(g, connection))
  return found.some((g) => g.access === "write") ? "act" : found.length ? "read" : undefined
}
export const grant = (c: Connection, access: Access): ConnectionGrant => ({ app: c.slug, ...(c.account_key && { key: c.account_key }), access: access === "act" ? "write" : "read" })
/** An agent's whole list with one account changed. A grant for every account of an app is split first, so the others keep theirs. */
export function regrant(grants: CoreAgent["connections"], connections: Connection[], connection: Connection, access?: Access): ConnectionGrant[] {
  const wide = grants === "all" ? connections.map((c) => grant(c, "act")) : grants.flatMap((g) => {
    const named = !g.key && connections.filter((c) => c.slug === g.app && c.account_key)
    return named && named.length ? named.map((c) => ({ ...g, key: c.account_key })) : [g]
  })
  return [...wide.filter((g) => !covers(g, connection)), ...(access ? [grant(connection, access)] : [])]
}
