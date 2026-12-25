import type { CoreInbound } from "../../../../../brain/src/core-contract"
import type { Printed, StepId } from "./model"
import { Refused, UNSURE } from "./refused"

type Fetch = Omit<Extract<CoreInbound, { type: "core.fetch"; run: string }>, "id">

/** What commands printed, read through `ask` from the computer that has it. `most` is where a step is long enough. */
export function printedBy(ask: (what: Fetch) => Promise<{ text?: string; next?: number }>, most: number) {
  /** Says why when it can't. Nothing was sent that he has to check. */
  const reach = async (what: Fetch) => {
    try { return await ask(what) } catch (error) {
      if (error instanceof Refused && error.code !== "refused" && error.code !== "not_found") throw new Refused(error.message === UNSURE ? "No answer yet. Try again." : "Remy is offline.")
      throw error
    }
  }
  return {
    output: async ({ run, step }: StepId) => {
      let text = ""
      for (let offset: number | undefined = 0; offset !== undefined && text.length < most;) {
        const part = await reach({ type: "core.fetch", run, step, ...(offset && { offset }) })
        text += part.text ?? ""
        offset = part.next
      }
      return text
    },
    printed: async (run: string, below?: number) => {
      const { text = "", next } = await reach({ type: "core.fetch", run, ...(below && { offset: below }) })
      return { printed: text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Printed), next }
    },
  }
}
