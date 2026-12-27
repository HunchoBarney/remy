import type { Device } from "@/bridge/types"

export const deviceRunner = (id: string) => "dev_" + id.slice(0, 16)

export function pairs<C extends { name: string; pc: boolean }>(devices: { d: Device }[], coders: C[]): Map<string, C> {
  const found = new Map<string, C>()
  for (const coder of coders) {
    if (!coder.pc) continue
    const name = coder.name.toLowerCase()
    if (coders.some((other) => other !== coder && other.pc && other.name.toLowerCase() === name)) continue
    const matches = devices.filter(({ d }) => d.kind === "windows" && d.computer?.toLowerCase() === name)
    if (matches.length === 1) found.set(matches[0].d.id, coder)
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
  const display = distinctNames(Array.from(labels, ([id, name]) => ({ id, name })))
  for (const [id, name] of labels) labels.set(id, display(id, name))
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
