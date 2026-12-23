import type { FeedItem } from "./feed.ts";
import { humanMailSender, type IncomingMail } from "./mail-source.ts";

export interface ContactWork {
  app: string;
  handle: string;
  name: string;
  id: string;
  title: string;
  at: number;
}

/** What an address is called, for showing it by name. Nothing he dealt with. */
export type KnownName = Pick<ContactWork, "app" | "id" | "handle" | "name">;

export function contactWork(items: FeedItem[], mail: IncomingMail[]): ContactWork[] {
  const work = new Map<string, ContactWork>();
  for (const item of [...items, ...mail]) {
    const { from, id, at } = item;
    const app = item.app ?? "gmail";
    if (!from || typeof id !== "string" || !Number.isFinite(at) || Math.abs(at) > 8.64e15 || work.has(id)) continue;
    if ("subject" in item && item.kind !== "person" && !item.canReply) continue;
    const source = from.handle ?? from.id;
    const handle = typeof source === "string" ? source.trim() : undefined;
    if (!handle || handle.length > 320 || !humanMailSender({ ...from, handle })) continue;
    if (["gmail", "outlook", "googlecalendar"].includes(app) && !/^[^\s<>@]+@[^\s<>@]+$/.test(handle)) continue;
    const title = "subject" in item ? item.subject : item.title;
    const name = typeof from.name === "string" && from.name.trim() || handle;
    if (typeof title === "string") work.set(id, { app, handle, name: name.slice(0, 160), id, title: title.slice(0, 240), at });
  }
  return [...work.values()].sort((a, b) => b.at - a.at).slice(0, 500);
}
