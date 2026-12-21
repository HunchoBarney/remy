import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"

const keys: [string, string[]][] = [
  ["Next, previous", ["J", "K"]], ["Open", ["↩"]], ["Back", ["Esc"]], ["Archive", ["E"]], ["Trash", ["#"]], ["Spam", ["!"]], ["Star", ["S"]], ["Unread", ["⇧U"]], ["Label", ["L"]],
  ["Reply", ["R"]], ["Reply all", ["A"]], ["Forward", ["F"]], ["Compose", ["C"]], ["Send", ["⌘↩"]], ["Search", ["/"]], ["Select", ["X"]], ["Select to here", ["⇧X"]], ["Undo", ["Z"]],
]

export function KeysCard({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent aria-describedby={undefined} className="sm:max-w-md">
        <DialogTitle>Keys</DialogTitle>
        <dl className="grid grid-cols-2 gap-x-8 gap-y-1.5 text-body">
          {keys.map(([name, caps]) => <div key={name} className="flex items-center justify-between gap-2"><dt>{name}</dt><dd className="flex gap-1">{caps.map((cap) => <Kbd key={cap}>{cap}</Kbd>)}</dd></div>)}
        </dl>
      </DialogContent>
    </Dialog>
  )
}
