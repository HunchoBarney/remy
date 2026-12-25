import { PanelLeft, PenLine } from "lucide-react"
import { Button } from "@/components/ui/button"
import { showMailFolders, useMailFolders } from "@/lib/mail-folders"
import { FOLDERS, leaf, SORTED } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { Act } from "./act"
import { ASIDES } from "./asides"
import { useDesk, useMail } from "./use-mail"

/** Over the list while the folders are away: the way back to them, where he is, and a new message. With `folders`, the app around Mail keeps them and has its own way back. */
export function FoldersBar({ folders }: { folders?: boolean }) {
  const desk = useDesk()
  const own = useMailFolders()
  const list = useMail((state) => state.list)
  const aside = useMail((state) => state.aside)
  if (folders ?? own) return null
  const { label = "" } = list.view
  const place = aside ? ASIDES[aside] : list.view.query ? "Search" : list.sorted ? SORTED[list.sorted] : FOLDERS.find(([id]) => id === label)?.[1] ?? leaf((list.account && desk.labelName(list.account, label)) ?? "")
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 px-1.5">
      {folders === undefined && <Button data-mail-folders size="sm" variant="ghost" aria-expanded={false} className="rounded-full px-2.5 text-muted-foreground" onClick={() => showMailFolders(true)}><PanelLeft />Folders</Button>}
      <span className={cn("min-w-0 flex-1 truncate text-lead font-semibold", folders !== undefined && "pl-2.5")}>{place}</span>
      <Act label="Compose" hint="C" onClick={() => desk.write()}><PenLine /></Act>
    </div>
  )
}
