import { useState } from "react"
import { Ellipsis } from "lucide-react"
import type { CodeClient } from "@/bridge/code"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { isActive, useActions, useOffline, useThread } from "./parts"
import { ProjectSetup } from "./project-setup"

/**
 * Removes a task's own copy of the project. Work that exists nowhere else is kept until he has read what would be lost
 * and says so. `then` runs only once the copy is gone.
 */
export function useCleanUp(client: CodeClient, threadId: string) {
  const actions = useActions(client)
  const [asking, setAsking] = useState<{ detail: string; running: boolean; then?: () => void }>()
  const key = `${threadId}:work`
  const find = () => client.getSnapshot().threads.find(t => t.id === threadId)
  const remove = async (then?: () => void) => {
    if (!await actions.run(key, { type: "removeWorkspace", threadId })) return
    const kept = find()?.kept
    if (kept) setAsking({ detail: kept.detail, running: kept.reason === "running", then })
    else then?.()
  }
  const discard = async (then?: () => void) => {
    if (await actions.run(key, { type: "removeWorkspace", threadId, discard: true }) && !find()?.kept) then?.()
  }
  const dialog = (
    <AlertDialog open={!!asking} onOpenChange={open => { if (!open) setAsking(undefined) }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{asking?.running ? "Still running" : "Lose this work?"}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere whitespace-pre-wrap">{asking?.detail}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{asking?.running ? "Close" : "Keep it"}</AlertDialogCancel>
          {!asking?.running && <AlertDialogAction variant="destructive" onClick={() => void discard(asking?.then)}>Discard work</AlertDialogAction>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
  return { remove, dialog }
}

/** The rarer things to do with a task. */
export function TaskMenu({ client, threadId, forgotten }: { client: CodeClient; threadId: string; forgotten?: () => void }) {
  const thread = useThread(client, threadId)
  const offline = useOffline(client)
  const actions = useActions(client)
  const cleanUp = useCleanUp(client, threadId)
  const [setup, setSetup] = useState(false)
  const [forgetting, setForgetting] = useState(false)
  const key = `${threadId}:work`
  if (!thread) return null
  const blocked = offline || isActive(thread) || actions.pending(key)
  const forget = async () => { if (await actions.run(key, { type: "forget", threadId })) forgotten?.() }
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="Task options" title="Task options"><Ellipsis /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem onSelect={() => setSetup(true)}>Project commands…</DropdownMenuItem>
        {!thread.readOnly && <>
          <DropdownMenuSeparator />
          {thread.workspaceMissing ?
            <DropdownMenuItem disabled={blocked} onSelect={() => void actions.run(key, { type: "restoreWorkspace", threadId })}>Restore folder</DropdownMenuItem> :
            <DropdownMenuItem disabled={blocked} onSelect={() => void cleanUp.remove()}>Remove folder</DropdownMenuItem>}
          <DropdownMenuItem variant="destructive" disabled={blocked} onSelect={() => setForgetting(true)}>Forget task…</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
    <ProjectSetup client={client} folderId={thread.folderId} open={setup} onOpenChange={setSetup} />
    <AlertDialog open={forgetting} onOpenChange={setForgetting}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="line-clamp-3 wrap-anywhere">Forget “{thread.title}”?</AlertDialogTitle>
          <AlertDialogDescription>Removes the conversation and the task’s folder from this Mac.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={blocked}
            onClick={() => void (thread.workspaceMissing ? forget() : cleanUp.remove(() => void forget()))}>Forget</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    {cleanUp.dialog}
  </>
}
