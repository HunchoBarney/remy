import type { Run, Thread } from "../core-contract.ts";
import type { CoreStore } from "./store.ts";

type Place = NonNullable<Thread["workspace"]>;

/** Every place a thread left something in on a computer that is still in Remy, with the run that computer knows it by. `brain` is the runner that has none. */
export function placesOf(store: CoreStore, thread: string, brain: string): { run: Run; place: Place }[] {
  const { workspace } = store.need("thread", thread);
  const sent = store.all("run", { thread }).filter((run) => run.sent && run.runner && run.runner !== brain);
  const last = workspace && sent.find((run) => run.runner === workspace.runner);
  const places = last ? [{ run: last, place: workspace }] : [];
  // It worked somewhere else before. That computer has a place, named by its first run there, with what its commands printed.
  if (new Set(sent.map((run) => run.runner)).size > 1) {
    for (const run of sent) if (run !== last) places.push({ run, place: { runner: run.runner!, id: run.id } });
  }
  return places.filter(({ place }) => store.get("runner", place.runner));
}
