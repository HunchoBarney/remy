import type { Note } from "@/bridge/notes"
import type { Fact } from "@/bridge/types"

const common = new Set("the and for with that this from are was were have has had not can will should would could what when how where why who which then than there their they them you your our but all out into about some more just need want like also new next last today tomorrow yesterday note notes untitled first every after before through try use one two only other keep prefer prefers bring look above near add ask left right over send leave while still wide open".split(" "))

function plain(text: string) {
  return text.replace(/data:image\/[^\s)"'<>]*/gi, "").replace(/\s+/g, " ").trim()
}

function phrase(text: string) {
  return plain(text).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim()
}

function mentions(body: string, title: string) {
  return !!title && !common.has(title) && ` ${body} `.includes(` ${title} `)
}

function linkKey(link: Note["links"][number]) {
  return `${link.kind}:${link.id}`
}

export function backlinks(note: Note, notes: Note[]): Note[] {
  if (note.trashed) return []
  const title = phrase(note.title)
  const links = new Set(note.links.map(linkKey))
  return notes.filter(other => !other.trashed && other.id !== note.id &&
    (other.links.some(link => links.has(linkKey(link))) || mentions(phrase(other.body), title)))
}

export interface GraphNode {
  key: string
  id: string
  kind: "note" | "fact" | "topic"
  label: string
  search: string
  neighbors: Set<string>
}

export function noteGraph(notes: Note[], facts: Fact[]) {
  const graph = new Map<string, GraphNode>()
  const topics = new Map<string, { label: string; members: Set<GraphNode> }>()
  const titles = new Map<string, GraphNode[]>()
  function add(kind: GraphNode["kind"], id: string, label: string, text: string) {
    const key = `${kind}:${id}`
    const node: GraphNode = { key, kind, id, label, search: text.toLowerCase(), neighbors: new Set() }
    graph.set(key, node)
    return node
  }
  function connect(a: GraphNode, b: GraphNode) {
    if (a === b) return
    a.neighbors.add(b.key)
    b.neighbors.add(a.key)
  }
  function candidate(key: string, label: string, node: GraphNode) {
    const group = topics.get(key) ?? { label, members: new Set() }
    group.members.add(node)
    topics.set(key, group)
  }
  function index(node: GraphNode, content: string) {
    const text = content.replace(/https?:\/\/[^\s<>()"]+/gi, url => {
      try {
        const host = new URL(url).hostname.replace(/^www\./, "")
        if (host) candidate(host, host, node)
      } catch { return " " }
      return " "
    })
    for (const word of new Set(phrase(text).split(" "))) {
      if (word.length > 32 || common.has(word) || !/\p{L}/u.test(word)) continue
      if (word.length < 3 && !/\p{Script=Han}/u.test(word)) continue
      candidate(word, word[0].toUpperCase() + word.slice(1), node)
    }
  }

  const active = notes.filter(note => !note.trashed)
  for (const note of active) {
    const title = plain(note.title)
    const content = `${title} ${plain(note.body)}`
    const text = [content, ...note.links.map(link => plain(link.label))].join(" ")
    const node = add("note", note.id, title || "Untitled", text)
    for (const link of note.links) candidate(linkKey(link), plain(link.label) || link.kind, node)
    index(node, content)
    const first = phrase(title).split(" ")[0]
    if (first) {
      const entries = titles.get(first) ?? []
      entries.push(node)
      titles.set(first, entries)
    }
  }
  for (const fact of facts) {
    const text = plain(fact.text)
    index(add("fact", fact.id, text || "Fact", text), text)
  }
  for (const note of active) {
    const body = phrase(note.body)
    for (const word of new Set(body.split(" "))) {
      for (const target of titles.get(word) ?? []) {
        if (mentions(body, phrase(target.label))) connect(graph.get(`note:${note.id}`)!, target)
      }
    }
  }
  const groups = [...topics].filter(([, group]) => group.members.size > 1)
  groups.sort(([, a], [, b]) => b.members.size - a.members.size)
  const counts = new Map<GraphNode, number>()
  for (const [key, { label, members }] of groups) {
    const visible = [...members].filter(node => key.includes(":") || (counts.get(node) ?? 0) < 3)
    if (visible.length < 2) continue
    if (visible.length === 2 && !key.includes(":") && visible[0].neighbors.has(visible[1].key)) continue
    const topic = add("topic", key, label, label)
    for (const node of visible) {
      connect(node, topic)
      counts.set(node, (counts.get(node) ?? 0) + 1)
    }
  }
  return graph
}
