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
    const rest = placed.filter(({ lane }) => lane >= max - 1).map(({ e }) => e)
    blocks.push({ kind: "more", id: `more-${rest[0].id}`, events: rest, start: Math.min(...rest.map((e) => e.start)), end: Math.max(...rest.map((e) => e.end)), column: max - 1, columns: max })
  }
  return blocks
}
