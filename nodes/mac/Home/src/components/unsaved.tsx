import { Button } from "@/components/ui/button"

/** Under words left in a box from before that nothing has saved: his to save, or to put back as it was. Without `onSave` it can't be saved now. */
export function Unsaved({ onSave, onDrop }: { onSave?: () => void; onDrop: () => void }) {
  return (
    <div className="flex items-center gap-1.5 text-small">
      <span role="status" className="text-muted-foreground">Not saved yet</span>
      {onSave && <Button size="xs" className="rounded-full px-3" onClick={onSave}>Save</Button>}<Button size="xs" variant="ghost" className="rounded-full px-3" onClick={onDrop}>Undo</Button>
    </div>
  )
}
