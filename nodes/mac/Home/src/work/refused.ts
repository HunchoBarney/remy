import type { CoreOutbound } from "../../../../../brain/src/core-contract"

/** `code` is why the brain turned it down, or "unsent" when it was held back here and the brain never heard of it. */
export class Refused extends Error {
  constructor(message: string, readonly code?: Extract<CoreOutbound, { type: "error" }>["code"] | "unsent") { super(message) }
}
/** Why something can't be shown. `gone`: it is gone for good, so there is no use in trying again. */
export const whyNot = (error: Error): { error: string; gone?: true } => ({ error: error.message, ...(error instanceof Refused && error.code === "not_found" && { gone: true as const }) })
export const OFFLINE = "Remy is offline. Nothing was sent."
export const UNSURE = "Remy didn’t confirm that. Check before you try again."
