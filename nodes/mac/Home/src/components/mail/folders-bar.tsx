import { PanelLeft, PenLine } from "lucide-react"
import { Button } from "@/components/ui/button"
import { showMailFolders, useMailFolders } from "@/lib/mail-folders"
import { FOLDERS, leaf, SORTED } from "@/lib/mail-words"
import { Act } from "./act"
import { useDesk, useMail } from "./use-mail"

/** Over the list while the folders are away: the way back to them, where he is, and a new message. */
export function FoldersBar() {
  const desk = useDesk()
  const shown = useMailFolders()
  const list = useMail((state) => state.list)
  if (shown) return null
  const { label = "" } = list.view
  const place = list.view.query ? "Search" : list.sorted ? SORTED[list.sorted] : FOLDERS.find(([id]) => id === label)?.[1] ?? leaf((list.account && desk.labelName(list.account, label)) ?? "")
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 px-1.5">
      <Button data-mail-folders size="sm" variant="ghost" aria-expanded={false} className="rounded-full px-2.5 text-muted-foreground" onClick={() => showMailFolders(true)}><PanelLeft />Folders</Button>
      <span className="min-w-0 flex-1 truncate font-medium">{place}</span>
      <Act label="Compose" hint="C" onClick={() => desk.write()}><PenLine /></Act>
    </div>
  )
}
