import { useContext } from "react"
import { CalendarDays, Check, Compass, ListChecks, Mail, MessageSquare, Music2, Phone, StickyNote, AppWindow } from "lucide-react"
import { FaceOnce, RemyMark } from "./remy-mark"
import { cn } from "@/lib/utils"

const icons: Record<string, typeof Mail> = {
  Calendar: CalendarDays,
  Safari: Compass,
  Reminders: ListChecks,
  Mail,
  Messages: MessageSquare,
  Spotify: Music2,
  Notes: StickyNote,
  Phone,
}

export function AppIcon({ app, className }: { app: string; className?: string }) {
  const once = useContext(FaceOnce)
  if (app === "Remy" && !once) return <span className={cn("grid size-6 place-items-center rounded-md bg-muted", className)}><RemyMark size={16} blink={false} /></span>
  const Icon = app === "Remy" ? Check : icons[app] ?? AppWindow
  return (
    <span className={cn("grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground", className)}>
      <Icon className="size-3.5" strokeWidth={1.75} />
    </span>
  )
}
