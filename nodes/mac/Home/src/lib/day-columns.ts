import type { CalEvent } from "@/bridge/types"

export const MAX_COLUMNS = 3

export type DayBlock =
  | { kind: "event"; e: CalEvent; column: number; columns: number }
  | { kind: "more"; id: string; events: CalEvent[]; start: number; end: number; column: number; columns: number }

/** Today's timed events as side-by-side columns: meetings that overlap share the width up to three across, and the rest of a bigger crowd folds into one "+N" column. Expects events sorted by start. */
export function dayColumns(timed: CalEvent[], max = MAX_COLUMNS): DayBlock[] {
  const blocks: DayBlock[] = []
  for (let i = 0; i < timed.length;) {
    const cluster = [timed[i]]
    let clusterEnd = timed[i].end
    for (i++; i < timed.length && timed[i].start < clusterEnd; i++) { cluster.push(timed[i]); clusterEnd = Math.max(clusterEnd, timed[i].end) }
    const lanes: number[] = []
    const placed = cluster.map((e) => {
      let lane = lanes.findIndex((endAt) => endAt <= e.start)
      if (lane === -1) { lane = lanes.length; lanes.push(e.end) } else lanes[lane] = e.end
      return { e, lane }
    })
    if (lanes.length <= max) {
      for (const { e, lane } of placed) blocks.push({ kind: "event", e, column: lane, columns: lanes.length })
      continue
    }
    for (const { e, lane } of placed) if (lane < max - 1) blocks.push({ kind: "event", e, column: lane, columns: max })
    const rest = placed.filter(({ lane }) => lane >= max - 1).map(({ e }) => e).sort((a, b) => a.start - b.start)
    for (let j = 0; j < rest.length;) {
      const run = [rest[j]]
      let runEnd = rest[j].end
      for (j++; j < rest.length && rest[j].start < runEnd; j++) { run.push(rest[j]); runEnd = Math.max(runEnd, rest[j].end) }
      if (run.length === 1) blocks.push({ kind: "event", e: run[0], column: max - 1, columns: max })
      else blocks.push({ kind: "more", id: `more-${run[0].id}`, events: run, start: run[0].start, end: runEnd, column: max - 1, columns: max })
    }
  }
  return blocks
}
