import type { CoreOutbound } from "../../../../../brain/src/core-contract"

/** `code` is why the brain turned it down, or "unsent" when it was held back here and the brain never heard of it. */
export class Refused extends Error {
  constructor(message: string, readonly code?: Extract<CoreOutbound, { type: "error" }>["code"] | "unsent") { super(message) }
}
export const OFFLINE = "Remy is offline. Nothing was sent."
export const UNSURE = "Remy didn’t confirm that. Check before you try again."
