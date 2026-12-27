import type { CoreInbound, CoreOutbound } from "../../../../../brain/src/core-contract"
import { Refused, UNSURE } from "./refused"
import type { Words } from "@/bridge/words"
import type { Command } from "./model"

type Watch = { retry: boolean; current: () => boolean; timedOut?: string; settle: (accepted: boolean) => void }
export const chatReceipts = new WeakMap<Command, Watch>()

export function staleReply(chat?: Command) {
  return chat && chatReceipts.get(chat)?.current() === false
}

type Draft = { sent?: Command; earlier?: Command; going?: { sent?: Command } }

const uncertainRetry = (watch: Watch | undefined, code: string) =>
  watch?.retry && code !== "conflict" && code !== "not_found"

class LateReplies {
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

type Reply = Extract<CoreOutbound, { type: "core" }>
/** Adding and removing computers is asked beside the core, on the same connection (docs/core-protocol.md). */
type RunnersInbound = { type: "runners.invite"; id: string } | { type: "runners.remove"; id: string; runner: string }
export type Invited = { type: "runners.invite"; id: string } & ({ code: string; command?: string } | { error: string })
export type Asked = CoreInbound | RunnersInbound
export type Sent<M = Asked> = M extends Asked ? Omit<M, "id"> : never
export type Answered<S> = S extends { type: "runners.invite" } ? Invited : Reply
interface Waiting { message: Asked; chat?: Command; done: (reply: never) => void; fail: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

type Received = Extract<CoreOutbound, { type: "core" | "error" }> | Invited | { type: "ok"; id: string }

export class CoreReplies {
  private waiting = new Map<string, Waiting>()
  private late = new LateReplies()

  constructor(private post: (message: Asked) => void) {}

  ask<T>(message: Asked, limit: number, chat?: Command) {
    return new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(message.id)
        if (chat) this.late.remember(chat, message.id)
        fail(new Refused(UNSURE))
      }, limit)
      this.waiting.set(message.id, { message, done, fail, timer, chat })
      const watch = chat && chatReceipts.get(chat)
      if (chat && watch?.timedOut) chatReceipts.set(chat, { ...watch, timedOut: undefined, retry: true })
      try { this.post(message) } catch (error) {
        if (chat && watch) chatReceipts.set(chat, watch)
        this.waiting.delete(message.id)
        clearTimeout(timer)
        fail(error)
      }
    })
  }

  receive(message: Received, words: Words | undefined, take: (reply: Pick<Reply, "changes" | "events">) => void) {
    const waiting = this.waiting.get(message.id)
    if (!waiting) {
      if ((message.type === "core" || message.type === "error" && message.code) && words) {
        const chat = this.late.receive(words, message.id, message.type === "error" ? message.code : undefined)
        if (chat && message.type === "core") {
          for (const [id, pending] of this.waiting) if (pending.chat === chat) {
            this.waiting.delete(id)
            clearTimeout(pending.timer)
            return pending.done(message as never)
          }
          take(message)
        }
      }
      return
    }
    this.waiting.delete(message.id)
    clearTimeout(waiting.timer)
    if (staleReply(waiting.chat)) return waiting.fail(new Refused(UNSURE))
    if (message.type !== "error") return waiting.done(message as never)
    if (message.current) take({ changes: [message.current] })
    const uncertain = waiting.chat && uncertainRetry(chatReceipts.get(waiting.chat), message.code)
    waiting.fail(new Refused(message.error || "That didn’t go through. Try again.", uncertain ? undefined : message.code))
  }

  replay() {
    for (const { message, chat } of this.waiting.values()) if (message.type === "core.change") {
      const watch = chat && chatReceipts.get(chat)
      if (watch) {
        const retry = watch.retry
        watch.retry = true
        try { this.post(message) } catch (error) { watch.retry = retry; throw error }
      } else this.post(message)
    }
  }

  drop(which: (waiting: Waiting) => boolean, why: string) {
    for (const [id, waiting] of this.waiting) if (which(waiting)) {
      this.waiting.delete(id)
      clearTimeout(waiting.timer)
      waiting.fail(new Refused(why))
    }
  }

  reset(why: string) {
    this.late = new LateReplies()
    this.drop(() => true, why)
  }
}
