import type { Words } from "@/bridge/words"
import type { Command } from "./model"

type Watch = { retry: boolean; current: () => boolean; timedOut?: string; settle: (accepted: boolean) => void }
export const chatReceipts = new WeakMap<Command, Watch>()

export function staleReply(chat?: Command) {
  return chat && chatReceipts.get(chat)?.current() === false
}

type Draft = { sent?: Command; earlier?: Command; going?: { sent?: Command } }

export const uncertainRetry = (watch: Watch | undefined, code: string) =>
  watch?.retry && code !== "conflict" && code !== "not_found"

export class LateReplies {
  private waiting = new WeakMap<Command, Set<string>>()

  remember(command: Command, id: string) {
    const watch = chatReceipts.get(command)
    if (!watch) return
    const ids = this.waiting.get(command) ?? new Set<string>()
    watch.timedOut = id
    ids.add(id)
    this.waiting.set(command, ids)
  }

  receive(words: Words | undefined, id: string, code?: string) {
    for (const [, draft] of words?.all<Draft>("ask:thread:") ?? []) {
      const command = draft.going?.sent ?? draft.earlier ?? draft.sent
      if (!command || !this.waiting.get(command)?.delete(id)) continue
      const watch = chatReceipts.get(command)
      if (!watch?.current()) return
      if (!code || (watch.timedOut === id && !uncertainRetry(watch, code))) watch.settle(!code)
      return command
    }
  }
}
