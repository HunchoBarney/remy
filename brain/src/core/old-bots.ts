import type { Bot } from "../bot-contract.ts";
import type { Agent, AgentDraft } from "../core-contract.ts";
import type { CoreStore } from "./store.ts";
import type { Work } from "./work.ts";

/** When a daily bot that had no time, and ran on his first visit to Bots, asks to run. */
const MORNING = 8 * 60;

type Copy = Pick<Agent, "tools"> & AgentDraft & { paused?: true };

/** `bot` as an agent that may do no more than it could: read Remy's own to-dos and calendar, if he let it. */
function copyOf(bot: Bot, time_zone: string): Copy {
  const daily = bot.trigger === "daily";
  return {
    name: bot.name, avatar: bot.avatar, instructions: bot.instructions,
    tools: (["tasks", "calendar"] as const).filter((group) => bot[group] !== "off"), read_only: true,
    ...(daily ? { schedule: { minute: bot.time ?? MORNING, time_zone } } : {}),
    ...(bot.confirmRun || bot.tasks === "ask" || bot.calendar === "ask" || (daily && bot.time === undefined) ? { ask_first: true as const } : {}),
    ...(bot.paused ? { paused: true as const } : {}),
  };
}

/** Whether his bots from before the core are in it, so their schedules are its own. */
export const copied = (store: CoreStore): boolean => store.sql.exec("SELECT 1 FROM core_old_bots LIMIT 1").toArray().length > 0;

/**
 * Copies his bots from before the core, which stay as they are. Doing it again adds only new ones and what he has since
 * changed in the old ones; a copy he changed or deleted here stays that way.
 */
export function copyBots(work: Work, bots: readonly Bot[], timeZone: string): void {
  const { store } = work;
  for (const bot of bots) {
    const [row] = store.sql.exec("SELECT agent, data FROM core_old_bots WHERE bot = ?", bot.id).toArray();
    const before: Copy | undefined = row && JSON.parse(String(row.data));
    const copy = copyOf(bot, before?.schedule?.time_zone ?? timeZone);
    if (JSON.stringify(before) === JSON.stringify(copy)) continue;
    let agent = row && String(row.agent);
    const free = (name: string) => {
      const taken = new Set(store.all("agent").filter(({ id }) => id !== agent).map(({ name }) => name.toLowerCase()));
      for (let n = 1; ; n++) { const next = n > 1 ? `${name.slice(0, 44)} ${n}` : name; if (!taken.has(next.toLowerCase())) return next; }
    };
    if (!agent) {
      const { paused, ...draft } = copy;
      agent = work.createAgent({ ...draft, name: free(copy.name) }, bot.id).id;
      if (paused) work.updateAgent(agent, { paused });
    } else if (store.get("agent", agent)) {
      const keys = [...new Set([...Object.keys(before!), ...Object.keys(copy)])] as (keyof Copy)[];
      const set = Object.fromEntries(keys.filter((key) => JSON.stringify(before![key]) !== JSON.stringify(copy[key])).map((key) => [key, copy[key] ?? null]));
      work.updateAgent(agent, { ...set, ...("name" in set ? { name: free(copy.name) } : {}) });
    }
    store.sql.exec("INSERT INTO core_old_bots (bot, agent, data) VALUES (?, ?, ?) ON CONFLICT (bot) DO UPDATE SET data = excluded.data", bot.id, agent, JSON.stringify(copy));
  }
}
