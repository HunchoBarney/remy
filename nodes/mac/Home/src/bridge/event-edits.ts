import type { CalEvent, Inbound } from "./types"

const ANSWER_MS = 15_000

/** Plain changes to events, each waiting to hear that whoever keeps the event has saved it. */
export class EventEdits {
  private waiting = new Map<string, (saved: boolean) => void>()

  /** `ask` sends the change and returns its id, or nothing if it was held back. */
  constructor(private ask: (event: CalEvent) => string | undefined) {}

  /** Resolves true once the change is saved, and false if it was refused, held back or never answered. */
  save(event: CalEvent): Promise<boolean> {
    const id = this.ask(event)
    if (!id) return Promise.resolve(false)
    return new Promise((resolve) => {
      this.waiting.set(id, resolve)
      setTimeout(() => this.settle(id, false), ANSWER_MS)
    })
  }

  answered(message: Inbound) {
    if (!("id" in message) || !message.id) return
    if (message.type === "calendar" || message.type === "ok" || message.type === "error") this.settle(message.id, message.type !== "error")
  }

  private settle(id: string, saved: boolean) {
    this.waiting.get(id)?.(saved)
    this.waiting.delete(id)
  }
}
