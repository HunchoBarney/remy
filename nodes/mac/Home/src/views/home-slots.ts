import { lazy, type ComponentType } from "react"

export type CodeSlot = { section: "decisions" | "working" | "ready"; openCode: () => void }
const code = Object.values(import.meta.glob<{ CodeHome: ComponentType<CodeSlot> }>("./code-home.tsx")).at(0)
const bots = Object.values(import.meta.glob<Record<"BotWork" | "BotApprovals", ComponentType<{ openBots: () => void }>>>("./bots-home.tsx")).at(0)

export const CodeHome = code && lazy(async () => ({ default: (await code()).CodeHome }))
export const BotWork = bots && lazy(async () => ({ default: (await bots()).BotWork }))
export const BotApprovals = bots && lazy(async () => ({ default: (await bots()).BotApprovals }))
