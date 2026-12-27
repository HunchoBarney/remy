import { REPLY_CHECK } from "../../../../../brain/src/mail-contract"
import type { RemyClient, RemyState } from "./client"
import type { CardReply } from "./types"

export async function answer(client: RemyClient, shown: RemyState, pressed: CardReply[], target: string, fail: (error: string) => undefined) {
  const review = "Check Sent, then review this reply again before sending."
  const current = () => client.state.homeGeneration === shown.homeGeneration && client.state.connection === "online" && client.state.featuresCurrent && shown.featuresCurrent && client.state.features === shown.features && client.state.features.includes(REPLY_CHECK)
  if (client.state.homeGeneration !== shown.homeGeneration) return
  if (!current()) return fail("Reconnect or update Remy to send Gmail replies. Check Sent before trying again.")
  const view = (state: RemyState): (CardReply | null)[] => pressed.map((reply) => {
    const item = [state.feed, state.mail ?? [], state.foundMail].flat().find(({ id }) => id === reply.item)
    if (item?.app !== "gmail") return reply.item.startsWith("gmail:") ? null : reply
    if (!item.connection_key || !item.conversation || !item.from?.handle) return null
    if (reply.key && client.mail.desk?.snapshot().composers[reply.key]?.pressed !== "same") return null
    const old = [shown.feed, shown.mail ?? [], shown.foundMail].flat().find((one) => one.id === reply.item)?.saved_reply
    if (state !== shown && item.saved_reply?.version !== old?.version && item.saved_reply?.version !== reply.over) return null
    const route = { account: item.connection_key, thread: item.conversation, to: item.from.handle, version: reply.over ?? reply.saved ?? item.saved_reply?.version ?? null }
    return { ...reply, route, seen: state.newerMail[reply.item]?.seen ?? [], ...(item.maybe_sent && { retry: true as const }) }
  })
  const replies = view(shown).filter((one): one is CardReply => !!one)
  const unchanged = () => current() && replies.length === pressed.length && JSON.stringify(replies) === JSON.stringify(view(client.state)) &&
    pressed.every(({ item }) => client.state.replyEdits[item] === shown.replyEdits[item])
  if (!unchanged()) return fail(review)
  const ready = await client.write({ type: "feed.prepare", replies }, target, "ok")
  if (!ready || shown.homeGeneration !== client.state.homeGeneration) return
  if (!ready.permit || !unchanged()) return fail(review)
  return client.write({ type: "feed.commit", replies, permit: ready.permit }, target, "feed", 60_000 * replies.length + 15_000)
}
