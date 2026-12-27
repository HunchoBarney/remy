import type { Run } from "../core-contract.ts";
import { neverBegan, NEXT } from "./states.ts";
import type { CoreStore } from "./store.ts";

/** How a thread's own work ended last. Work that never began counts only where there is no other, and its newest merge only with `merges` and if that failed. */
export function lastEnd(store: CoreStore, thread: string, merges?: true): Pick<Run, "id" | "state" | "reason"> | undefined {
  let unbegun: Pick<Run, "id" | "state" | "reason"> | undefined, counts = merges;
  for (let before: number | undefined; ;) {
    const { events, more } = store.events(thread, { before });
    for (const { run: id, body } of [...events].reverse()) {
      if (body.type !== "run" || NEXT[body.state].length || !id) continue;
      const run = store.get("run", id);
      if (run?.merge) {
        if (counts && body.state === "failed") return { ...body, id };
        counts = undefined;
        continue;
      }
      if (!run || !neverBegan(run)) return { ...body, id };
      unbegun ??= { ...body, id };
    }
    if (!more) return unbegun;
    before = events[0].seq;
  }
}
