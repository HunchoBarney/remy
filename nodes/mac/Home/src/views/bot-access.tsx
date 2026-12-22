import type { Bot, BotAccess, BotDraft } from "@/bridge/types"

export const grants = { tasks: "Open Remy tasks · titles and due dates", calendar: "Remy calendar · titles and times through tomorrow" }
export const access = Object.keys(grants) as (keyof typeof grants)[]
export const sources = (bot: BotDraft, level: BotAccess) => access.filter(key => bot[key] === level).map(key => grants[key]).join("; ")

export function HostedNotice() {
  return <p className="text-small text-muted-foreground">Runs send instructions, requests and selected data to hosted AI and count toward your plan. Remy stores instructions and run history (requests and results) in the cloud.</p>
}

export function BotAccessSummary({ bot }: { bot: Bot }) {
  return <div className="space-y-1 text-small">
    <p>Allowed · {sources(bot, "allow") || "No sources"}</p>
    <p>Ask each run · {[bot.confirmRun && "Start", sources(bot, "ask")].filter(Boolean).join("; ") || "None"}</p>
    <HostedNotice />
  </div>
}
