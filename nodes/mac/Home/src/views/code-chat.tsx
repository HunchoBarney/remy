import { codeClient } from "@/bridge/code"
import { Button } from "@/components/ui/button"

export function UseInCode({ text, openCode, client = codeClient }: {
  text: string; openCode: () => void; client?: Pick<typeof codeClient, "openDraft"> & Partial<Pick<typeof codeClient, "connected">>
}) {
  if (!text.trim() || client.connected?.() === false) return null
  return (
    <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => {
      client.openDraft(text)
      openCode()
    }}>Use in Code</Button>
  )
}
