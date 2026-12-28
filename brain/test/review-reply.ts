import { connectionKey } from "../src/apps.ts";

export async function onPress(home: any, message: Record<string, any>, write: (frame: Record<string, unknown>) => Promise<any>, displayed?: string[]) {
  const { id, type } = message;
  if (type === "feed.send" && message.replies.some((one: any) => one.item.startsWith("gmail:"))) {
    const replies = await Promise.all(message.replies.map(async (one: any) => {
      const item = home.answerable(one.item);
      if (!item?.gmailAccount) return one;
      const account = await connectionKey("gmail", item.gmailAccount);
      return { ...one, route: { account, thread: item.ref?.thread, to: item.from?.handle, version: home.feed.savedFor(item)?.version ?? null },
        ...(home.feed.unsent(one.item) && { retry: true }) };
    }));
    const ready = await write({ type: "feed.prepare", id, replies });
    if (ready?.permit) return write({ type: "feed.commit", id, replies, permit: ready.permit });
    return ready;
  }
  if (type === "mail.send" && message.compose?.thread && !message.compose.forward) {
    const compose = { ...message.compose };
    if (!("shown" in compose) && !compose.seen) compose.shown = displayed;
    const pending = (await home.homeMailDesk())?.outbox.items().find((row: { key: string }) => row.key === compose.key)?.state;
    const body = { id, compose, hold: message.hold, ...(pending === "unsure" && { retry: true }) };
    const ready = await write({ type: "mail.prepare", ...body });
    if (ready?.permit) return write({ type: "mail.commit", ...body, permit: ready.permit });
    return ready;
  }
  return write(message);
}
