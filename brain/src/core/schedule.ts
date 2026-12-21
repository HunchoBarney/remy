import { dueOn } from "../bots.ts";
import { localDay, nextDay } from "../calendar.ts";
import type { Schedule } from "../core-contract.ts";

/** The first time `schedule` comes due after `after`. A time the clocks skip comes as late as the skip. */
export function nextRun({ minute, days, time_zone }: Schedule, after: number): number {
  const today = localDay(after, time_zone);
  for (let n = 0; n <= 8; n++) {
    const day = nextDay(today, n);
    if (days?.length && !days.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) continue;
    const at = dueOn({ time: minute }, day, time_zone);
    if (at > after) return at;
  }
  return Infinity;
}
