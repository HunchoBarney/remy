import type { CodeSnapshot, CodeThread, CodeUpdate } from "./code"

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => key in right && same(left[key], right[key]))
}

/** `next`, holding on to every part of `last` that is equal, so only what changed is drawn again. */
function keep<T>(last: T, next: T): T {
  if (last === next || !last || !next || typeof last !== "object" || typeof next !== "object") return next
  if (Array.isArray(last) && Array.isArray(next)) {
    const kept = next.map((item, i) => keep(last[i], item))
    return kept.length === last.length && kept.every((item, i) => item === last[i]) ? last : kept as T
  }
  return same(last, next) ? last : next
}

function keepThread(last: CodeThread | undefined, next: CodeThread): CodeThread {
  if (!last) return next
  const kept = { ...next } as Record<string, unknown>
  let changed = Object.keys(last).length !== Object.keys(next).length
  for (const key of Object.keys(next) as (keyof CodeThread)[]) {
    kept[key] = keep<unknown>(last[key], next[key])
    if (kept[key] !== last[key]) changed = true
  }
  return changed ? kept as CodeThread : last
}

/** Six tasks can stream at once, each push naming all of them: an unchanged task keeps its identity. */
export function keepUnchanged(last: CodeSnapshot, next: CodeSnapshot): CodeSnapshot {
  const before = new Map(last.threads.map(thread => [thread.id, thread]))
  const threads = next.threads.map(thread => keepThread(before.get(thread.id), thread))
  return {
    ...next,
    folders: keep(last.folders, next.folders),
    models: keep(last.models, next.models),
    github: keep(last.github, next.github),
    threads: threads.length === last.threads.length && threads.every((thread, i) => thread === last.threads[i]) ? last.threads : threads,
  }
}

const merge = <T extends object>(base: T, changes: object) => {
  const merged = { ...base } as Record<string, unknown>
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete merged[key]
    else merged[key] = value
  }
  return merged as T
}

export function applyUpdate(state: CodeSnapshot, { since: _, threads = [], removed = [], ...fields }: CodeUpdate): CodeSnapshot {
  const changes = new Map(threads.map(thread => [thread.id, thread]))
  const apply = (thread: CodeThread) => {
    const change = changes.get(thread.id)
    if (!change) return thread
    changes.delete(thread.id)
    const { stepsFrom, ...rest } = change
    const next = merge(thread, rest)
    if (stepsFrom != null) next.steps = [...thread.steps.slice(0, stepsFrom), ...(rest.steps ?? [])]
    return next
  }
  const next = merge(state, fields)
  next.threads = state.threads.filter(thread => !removed.includes(thread.id)).map(apply)
  for (const { stepsFrom: _, ...thread } of changes.values()) next.threads.push(merge({ steps: [] }, thread) as unknown as CodeThread)
  return next
}
