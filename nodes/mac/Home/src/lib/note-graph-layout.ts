import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force"
import type { GraphNode } from "./note-graph"

export type Point = { x: number; y: number }
type Vertex = Point & { node: GraphNode }

export function layoutGraph(graph: Map<string, GraphNode>, center: GraphNode | undefined, filters: {
  depth: number; query: string; notes: boolean; facts: boolean; topics: boolean; repel: number; distance: number
}) {
  const local = new Set(center ? [center.key] : [])
  if (center) {
    for (let i = 0; i < filters.depth; i++) {
      for (const key of [...local]) graph.get(key)?.neighbors.forEach(next => local.add(next))
    }
  }
  const query = filters.query.trim().toLowerCase()
  const vertices = new Map<string, Vertex>()
  for (const node of graph.values()) {
    if (center && !local.has(node.key)) continue
    if (node.kind === "topic" ? !filters.topics : node.kind === "note" ? !filters.notes : !filters.facts) continue
    if (!node.search.includes(query)) continue
    vertices.set(node.key, { node, x: NaN, y: NaN })
  }
  const nodes = [...vertices.values()]
  const links: { source: Vertex; target: Vertex }[] = []
  for (const source of nodes) {
    for (const key of source.node.neighbors) {
      const target = vertices.get(key)
      if (target && key > source.node.key) links.push({ source, target })
    }
  }
  const ticks = nodes.length > 250 ? 32 : 70
  forceSimulation(nodes).stop().alphaDecay(1 - Math.pow(0.05, 1 / ticks))
    .force("charge", forceManyBody().strength(-filters.repel))
    .force("collision", forceCollide(14))
    .force("x", forceX().strength(0.035))
    .force("y", forceY().strength(0.075))
    .force("links", forceLink<Vertex, typeof links[number]>(links).distance(filters.distance))
    .tick(ticks)

  nodes.sort((a, b) => b.node.neighbors.size - a.node.neighbors.size)
  const xs = nodes.map(n => n.x)
  const ys = nodes.map(n => n.y)
  const left = Math.min(0, ...xs), right = Math.max(0, ...xs)
  const top = Math.min(0, ...ys), bottom = Math.max(0, ...ys)
  for (const node of nodes) {
    node.x -= (left + right) / 2
    node.y -= (top + bottom) / 2
  }
  return { nodes, links, width: right - left, height: bottom - top }
}
