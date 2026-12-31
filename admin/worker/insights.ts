import type { Attention, Funnel, Inbox } from "../shared/types.ts";
import type { Source } from "./source.ts";
import type { Store } from "./store.ts";

const DAY_MS = 86_400_000;

/** The funnel's stages over each person's journey; day 2 and day 7 count only people whose window has passed. */
export function funnelOf(people: Funnel["people"]): Funnel {
  const count = (key: keyof Funnel["people"][number]) => people.filter((row) => row[key] !== undefined && row[key] !== false).length;
  const of = people.length;
  return {
    stages: [
      { key: "invited", label: "Invited", count: of, of },
      { key: "installed", label: "Installed", count: count("installed"), of },
      { key: "onboarded", label: "Set up", count: count("onboarded"), of },
      { key: "firstRequest", label: "First request", count: count("firstRequest"), of },
      { key: "day2", label: "Back day 2", count: count("day2"), of: people.filter((row) => row.day2 !== undefined).length },
      { key: "day7", label: "Back day 7", count: count("day7"), of: people.filter((row) => row.day7 !== undefined).length },
    ],
    people,
  };
}

/** What needs the owner today: failures since yesterday (UTC) by app and reason, testers at their cap, unseen crashes, unread feedback, devices that took over a sign-in. */
export async function attention(source: Source, store: Pick<Store, "marked">, now = Date.now()): Promise<Attention> {
  const since = Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;
  const [requests, people, overview, inbox, read, seen, relinks] = await Promise.all([
    source.requests({ since }), source.people(), source.overview(), source.inbox(), store.marked("read"), store.marked("seen"), source.relinks(),
  ]);
  const groups = new Map<string, Attention["failures"][number]>();
  for (const row of requests ?? []) {
    if (row.outcome === "ok") continue;
    const reason = row.reason ?? "unknown";
    const key = `${row.app}|${reason}|${row.outcome}`;
    const group = groups.get(key) ?? { app: row.app, reason, outcome: row.outcome, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  return {
    failures: [...groups.values()].sort((a, b) => b.count - a.count),
    capped: people
      .filter((person) => !person.owner && !person.revoked && !person.plan && person.centsToday >= overview.caps.home + (person.extraToday ?? 0))
      .map((person) => ({ id: person.id, name: person.name, cents: person.centsToday, cap: overview.caps.home + (person.extraToday ?? 0) })),
    newCrashes: inbox.crashes.filter((crash) => !seen.has(crash.id)).length,
    unreadFeedback: inbox.feedback.filter((note) => !read.has(note.id)).length,
    relinks: (relinks ?? []).filter((move) => move.bound && move.at >= since)
      .map((move) => ({ home: move.home, name: people.find((person) => person.id === move.home)?.name ?? move.home, to: move.to, at: move.at })),
    missing: requests ? [] : ["requests"],
  };
}

/** The inbox with the owner's read marks and which crash reports are new to him. */
export async function inboxWithMarks(source: Source, store: Store): Promise<Inbox> {
  const [inbox, read, seen] = await Promise.all([source.inbox(), store.marked("read"), store.marked("seen")]);
  return {
    feedback: inbox.feedback.map((note) => ({ ...note, read: read.has(note.id) })),
    crashes: inbox.crashes,
    newCrashes: inbox.crashes.filter((crash) => !seen.has(crash.id)).map((crash) => crash.id),
  };
}
