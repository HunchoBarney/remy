import type { Run, Thread } from "../core-contract.ts";

type Place = NonNullable<Thread["workspace"]>;

/** Every place a thread left something in, with the run that computer knows it by. */
export function placesOf(runs: Run[], workspace: Thread["workspace"]): { run: Run; place: Place }[] {
  const sent = runs.filter((run) => run.sent && run.runner);
  const last = workspace && sent.find((run) => run.runner === workspace.runner);
  const places = last ? [{ run: last, place: workspace }] : [];
  // It worked somewhere else before. That computer has a place, named by its first run there, with what its commands printed.
  if (new Set(sent.map((run) => run.runner)).size > 1) {
    for (const run of sent) if (run !== last) places.push({ run, place: { runner: run.runner!, id: run.id } });
  }
  return places;
}
