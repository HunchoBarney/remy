import type { Bot } from "../bot-contract.ts";
import { dueOn } from "../bots.ts";
import { localDay } from "../calendar.ts";
import type { Agent, AgentDraft } from "../core-contract.ts";
import type { Sql } from "../memory.ts";
import type { Work } from "./work.ts";

/** When a daily bot that had no time, and ran on his first visit to Bots, asks to run. */
const MORNING = 8 * 60;

type Set = Parameters<Work["updateAgent"]>[1];
type Copy = Pick<Agent, "tools"> & AgentDraft & { paused?: true };

/** `bot` as an agent that may do no more than it could: a look at Remy's own to-dos and calendar, if he let it, and a yes before each run if it needed one. */
function copyOf(bot: Bot, time_zone: string): Copy {
  const daily = bot.trigger === "daily";
  const asks = bot.confirmRun || bot.tasks === "ask" || bot.calendar === "ask";
  return {
    name: bot.name, avatar: bot.avatar, instructions: bot.instructions,
    tools: (["tasks", "calendar"] as const).filter((group) => bot[group] !== "off"), read_only: true, glance: true,
    ...(daily ? { schedule: { minute: bot.time ?? MORNING, time_zone } } : {}),
    ...(asks ? { ask_always: true as const } : daily && bot.time === undefined ? { ask_first: true as const } : {}),
    ...(bot.paused ? { paused: true as const } : {}),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What to change in `live`, the copy as it is now, after he changed the old bot from `before` to `copy`. Where he changed both, the copy keeps his change, but never access he has since taken from the old bot. */
function news(live: Agent, before: Copy, copy: Copy): Set {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(copy)])] as (keyof Copy)[];
  const set: Record<string, unknown> = {};
  for (const key of keys) {
    if (same(before[key], copy[key])) continue;
    if (same(live[key], before[key])) set[key] = copy[key] ?? null;
    else if (key === "tools" && live.tools !== "all") set.tools = live.tools.filter((group) => !before.tools.includes(group) || copy.tools.includes(group));
  }
  return set as Set;
}

/** Whether his bots from before the core are in it, so their schedules are its own. */
export const copied = (sql: Sql): boolean => sql.exec("SELECT 1 FROM core_old_bots LIMIT 1").toArray().length > 0;

/**
 * Copies his bots from before the core, which stay as they are. Doing it again adds only new ones and what he has since
 * changed in the old ones; a copy he deleted here stays that way. `visits`: the day each old bot last ran by itself, so
 * none runs twice in a day.
 */
export function copyBots(work: Work, bots: readonly Bot[], visits: Readonly<Record<string, string>>, timeZone: string): void {
  const { store } = work;
  for (const bot of bots) {
    const [row] = store.sql.exec("SELECT agent, name, visit, data FROM core_old_bots WHERE bot = ?", bot.id).toArray();
    const before: Copy | undefined = row && JSON.parse(String(row.data));
    const copy = copyOf(bot, before?.schedule?.time_zone ?? timeZone);
    const visit = visits[bot.id] ?? "";
    if (same(before, copy) && row.visit === visit) continue;
    let agent = row && String(row.agent), name = row && String(row.name);
    const free = (name: string) => {
      const taken = new Set(store.all("agent").filter(({ id, deleted }) => id !== agent && !deleted).map(({ name }) => name.toLowerCase()));
      for (let n = 1; ; n++) { const next = n > 1 ? `${name.slice(0, 44)} ${n}` : name; if (!taken.has(next.toLowerCase())) return next; }
    };
    let scheduled = false;
    const found = agent ? store.get("agent", agent) : undefined;
    const live = found && !found.deleted ? found : undefined;
    if (!agent) {
      const { paused, ...draft } = copy;
      name = free(copy.name);
      agent = work.createAgent({ ...draft, name }, bot.id).id;
      if (paused) work.updateAgent(agent, { paused });
      scheduled = true;
    } else if (live) {
      const set = news({ ...live, name: live.name === name ? before!.name : live.name }, before!, copy);
      if (set.name) set.name = name = free(copy.name);
      if (Object.keys(set).length) work.updateAgent(agent, set);
      if (set.paused) work.stopRuns(work.activeRuns().flatMap((run) => (run.agent === agent ? [run.id] : [])));
      scheduled = "schedule" in set;
    }
    const { schedule } = store.get("agent", agent) ?? {};
    if (schedule) {
      const today = localDay(store.now, schedule.time_zone);
      const due = (day: string) => dueOn({ time: schedule.minute }, day, schedule.time_zone);
      if (scheduled && visit !== today) store.setFired(agent, due(today) - 1);
      else if (visit && (scheduled || row?.visit !== visit)) store.setFired(agent, Math.max(due(visit), store.fired(agent, 0)));
    }
    store.sql.exec(`INSERT INTO core_old_bots (bot, agent, name, visit, data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (bot) DO UPDATE SET name = excluded.name, visit = excluded.visit, data = excluded.data`, bot.id, agent, name, visit, JSON.stringify(copy));
  }
}

/** The core ran the copy of `bot` on `day`, which the old bot now knows too. */
export function ranHere(sql: Sql, bot: string, day: string): void {
  sql.exec("UPDATE core_old_bots SET visit = ? WHERE bot = ?", day, bot);
}
