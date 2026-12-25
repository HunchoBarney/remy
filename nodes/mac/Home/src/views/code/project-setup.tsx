import type { CodeClient } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useActions, useDraft, useFolder, useOffline } from "./parts"
import "./harness.css"

/** The commands Remy may run for a project. Saving is his yes to exactly what is written here. */
export function ProjectSetup({ client, folderId, open, onOpenChange }: {
  client: CodeClient; folderId: string; open: boolean; onOpenChange: (open: boolean) => void
}) {
  const folder = useFolder(client, folderId)
  if (!folder) return null
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle className="pr-6 wrap-anywhere">Set up {folder.name}</DialogTitle>
        <Fields client={client} folderId={folderId} close={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function Fields({ client, folderId, close }: { client: CodeClient; folderId: string; close: () => void }) {
  const setup = useFolder(client, folderId)?.setup
  const offline = useOffline(client)
  const actions = useActions(client)
  const was = { install: setup?.install ?? setup?.suggestedInstall ?? "", test: setup?.test ?? setup?.suggestedTest ?? "" }
  const [install, setInstall] = useDraft(client, `setup-install:${folderId}`, was.install)
  const [test, setTest] = useDraft(client, `setup-test:${folderId}`, was.test)
  const done = () => { setInstall(was.install); setTest(was.test); close() }
  const key = `setup:${folderId}`
  const pending = actions.pending(key)
  const field = (label: string, about: string, value: string, change: (value: string) => void, suggested: boolean) => (
    <label className="block font-medium">{label}{suggested && <span className="font-normal text-muted-foreground"> · Suggested</span>}
      <span className="block text-small font-normal text-muted-foreground">{about}</span>
      <input type="text" className="code-field mt-1.5 font-mono text-small font-normal" spellCheck={false} autoCapitalize="off" autoCorrect="off"
        aria-label={label} value={value} readOnly={pending} onChange={e => change(e.target.value)} />
    </label>
  )
  return (
    <form className="space-y-4" onSubmit={async e => {
      e.preventDefault()
      const saved = await actions.run(key, {
        type: "saveSetup", folderId, ...(install.trim() && { install: install.trim() }), ...(test.trim() && { test: test.trim() }),
      })
      if (saved) done()
    }}>
      <DialogDescription className="sr-only">Commands Remy runs in this project’s tasks</DialogDescription>
      {field("Install", "Gets a new task ready to build and run.", install, setInstall, !setup?.install && !!install && install === setup?.suggestedInstall)}
      {field("Test", "Checks the work.", test, setTest, !setup?.test && !!test && test === setup?.suggestedTest)}
      {actions.error(key) && <p role="alert" className="wrap-anywhere text-destructive">{actions.error(key)}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={done}>Cancel</Button>
        <Button variant="primary" type="submit" disabled={pending || offline}>{pending ? "Saving…" : "Save commands"}</Button>
      </div>
    </form>
  )
}
