import { Avatar, AvatarBadge, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage } from "@/components/ui/avatar"
import type { Person } from "@/bridge/types"
import { cn } from "@/lib/utils"
import { AppLogo } from "./app-logo"

const tints = [
  "bg-[#E8EEFD] text-[#2F5BD3] dark:bg-[#2F5BD3]/30 dark:text-[#B4C8FF]",
  "bg-[#FDE8EB] text-[#C0324A] dark:bg-[#C0324A]/30 dark:text-[#FFB8C3]",
  "bg-[#EEF7DC] text-[#4F7A12] dark:bg-[#4F7A12]/35 dark:text-[#CDE89A]",
  "bg-[#FDF0DD] text-[#A8661A] dark:bg-[#A8661A]/35 dark:text-[#F7CD95]",
  "bg-[#F1E9FB] text-[#6E3FB8] dark:bg-[#6E3FB8]/35 dark:text-[#D6C2F7]",
  "bg-[#E3F4F4] text-[#1C7272] dark:bg-[#1F7A7A]/35 dark:text-[#A6E0E0]",
]
const tint = (name: string) => tints[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % tints.length]
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const lettered = /[\p{L}\p{N}]/u
/** The first letter of each word, a whole grapheme at a time, so an emoji or a supplementary-plane letter is never split in half. */
export function initials(name: string, n: number) {
  const words = name.replace(/^[#@]/, "").trim().split(/\s+/).filter(Boolean).map((w) => [...graphemes.segment(w)].map((g) => g.segment))
  const firsts = words.map((w) => w.find((g) => lettered.test(g))).filter((g): g is string => Boolean(g))
  return (firsts.length ? firsts : words.map((w) => w[0]).filter(Boolean)).slice(0, n).join("").toUpperCase()
}
export const logoOf = (app: string) => `https://logos.composio.dev/api/${app}`

/** A person's face: their photo when the app gives one, else their initials on a tint. An app badge sits on the corner when given. */
export function PersonAvatar({ person, size = "default", app, className }: { person: Person; size?: "sm" | "default" | "lg"; app?: string; className?: string }) {
  return (
    <Avatar size={size} className={cn("shrink-0", className)}>
      {person.avatar && <AvatarImage src={person.avatar} alt="" />}
      <AvatarFallback className={cn("text-[10px] font-semibold", size === "lg" && "text-[12px]", tint(person.name))}>{initials(person.name, size === "sm" ? 1 : 2)}</AvatarFallback>
      {app && (
        <AvatarBadge className="size-3.5! bg-background p-px">
          <AppLogo src={logoOf(app)} name={app} className="size-full rounded-[3px] text-[7px]" />
        </AvatarBadge>
      )}
    </Avatar>
  )
}

export function People({ people, max = 4, size = "sm" }: { people: Person[]; max?: number; size?: "sm" | "default" }) {
  return (
    <AvatarGroup>
      {people.slice(0, max).map((p) => <PersonAvatar key={p.name} person={p} size={size} />)}
      {people.length > max && <AvatarGroupCount className="text-[10px] tabular">+{people.length - max}</AvatarGroupCount>}
    </AvatarGroup>
  )
}
