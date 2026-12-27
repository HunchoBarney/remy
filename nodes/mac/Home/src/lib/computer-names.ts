import type { Device } from "@/bridge/types"

export const deviceRunner = (id: string) => "dev_" + id.slice(0, 16)

/** Which device each coding computer is, by what Windows calls both. A PC whose app was set up again is listed twice for a while, so the one in use counts. */
export function pairs<C extends { name: string; pc: boolean; online: boolean; reportedOnline?: boolean }>(devices: { d: Device }[], coders: C[]): Map<string, C> {
  const found = new Map<string, C>()
  for (const coder of [...coders].reverse().sort((a, b) => Number(b.reportedOnline ?? b.online) - Number(a.reportedOnline ?? a.online))) {
    if (!coder.pc) continue
    const matches = devices.filter(({ d }) => d.kind === "windows" && d.computer?.toLowerCase() === coder.name.toLowerCase() && !found.has(d.id))
      .sort((a, b) => Number(b.d.online === true) - Number(a.d.online === true) || (b.d.linked_at ?? 0) - (a.d.linked_at ?? 0))
    if (matches.some(({ d }) => d.nickname) && (matches.length > 1 || coders.some((c) => c !== coder && c.pc && c.name.toLowerCase() === coder.name.toLowerCase()))) continue
    if (matches.length) found.set(matches[0].d.id, coder)
  }
  return found
}

export function computerLabels(devices: Device[], computers: { id: string; name: string; nickname?: string }[], linked: Map<string, { id: string }>) {
  const labels = new Map<string, string>()
  const paired = new Set([...linked.values()].map((c) => c.id))
  for (const d of devices) {
    const twice = d.computer && devices.some((other) => other.id !== d.id && other.name === d.name)
    labels.set(d.id, d.nickname ?? (d.this ? "This Mac" : d.name + (twice ? ` (${d.computer})` : "")))
  }
  for (const c of computers) if (!paired.has(c.id)) labels.set(c.id, c.nickname ?? c.name)
  if (devices.some((d) => d.nickname) || computers.some((c) => c.nickname)) {
    const display = distinctNames(Array.from(labels, ([id, name]) => ({ id, name })))
    for (const [id, name] of labels) labels.set(id, display(id, name))
  }
  return labels
}

export function distinctNames(rows: { id: string; name: string }[]) {
  const same = new Map<string, string[]>()
  for (const { id, name } of rows) {
    const key = name.normalize().trim().replace(/\s+/g, " ").toLowerCase()
    const group = same.get(key)
    if (group) group.push(id)
    else same.set(key, [id])
  }
  const numbers = new Map<string, number>()
  for (const [name, group] of same) {
    if (group.length < 2) continue
    let next = 1
    for (const id of group.sort()) {
      while (same.has(`${next} · ${name}`)) next++
      numbers.set(id, next++)
    }
  }
  return (id: string, name: string) => numbers.has(id) ? `${numbers.get(id)} · ${name}` : name
}
