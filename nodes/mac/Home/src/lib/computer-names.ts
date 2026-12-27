export const deviceRunner = (id: string) => "dev_" + id.slice(0, 16)

export function distinctNames(rows: { id: string; name: string }[]) {
  const same = new Map<string, string[]>()
  for (const { id, name } of rows) {
    const key = name.normalize().toLowerCase()
    const group = same.get(key)
    if (group) group.push(id)
    else same.set(key, [id])
  }
  const numbers = new Map<string, number>()
  for (const group of same.values()) {
    if (group.length > 1) group.sort().forEach((id, index) => numbers.set(id, index + 1))
  }
  return (id: string, name: string) => numbers.has(id) ? `${numbers.get(id)} · ${name}` : name
}
