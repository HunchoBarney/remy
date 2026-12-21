import type { ReactNode } from "react"
import { CommandGroup } from "@/components/ui/command"

/** The most results one ⌘K group lists. Its heading counts the rest, so typing more narrows them. */
export const PALETTE_GROUP_LIMIT = 6

export function PaletteGroup<T>({ heading, items, children }: { heading: string; items: readonly T[]; children: (item: T, index: number) => ReactNode }) {
  if (!items.length) return null
  const shown = items.slice(0, PALETTE_GROUP_LIMIT)
  return (
    <CommandGroup heading={shown.length < items.length ? `${heading} · ${shown.length} of ${items.length}` : heading}>
      {shown.map(children)}
    </CommandGroup>
  )
}
