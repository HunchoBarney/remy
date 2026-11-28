import { Check, Copy } from "@phosphor-icons/react";
import { Dialog as Primitive } from "radix-ui";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "./ui.tsx";

/** Where the last press was, so a card grows out of the row or button that opened it. */
let origin = { x: innerWidth / 2, y: innerHeight / 2 };
addEventListener("pointerdown", (event) => (origin = { x: event.clientX, y: event.clientY }), { capture: true });

/** One centred card over the dimmed page, the way Remy Home opens anything. Esc or a click outside closes it. */
export function Sheet({ open, onOpenChange, title, children, width = 460 }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; children: ReactNode; width?: number;
}) {
  const at = useRef(origin);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) at.current = origin;
  wasOpen.current = open;
  return (
    <Primitive.Root open={open} onOpenChange={onOpenChange}>
      <Primitive.Portal>
        <Primitive.Overlay className="scrim fixed inset-0 z-40 bg-black/25 backdrop-blur-[2px] dark:bg-black/60" />
        <Primitive.Content
          aria-describedby={undefined}
          className="card-pop fixed top-1/2 left-1/2 z-50 max-h-[85vh] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[20px] border border-line bg-raised shadow-[0_24px_80px_-20px_rgba(0,0,0,0.35)] outline-none"
          style={{ maxWidth: width, transformOrigin: `calc(${at.current.x}px - 50vw + 50%) calc(${at.current.y}px - 50vh + 50%)` }}
        >
          <Primitive.Title className="px-6 pt-5 text-[17px] font-semibold tracking-[-0.015em]">{title}</Primitive.Title>
          {children}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

export function Confirm({ open, onOpenChange, title, body, action, danger, busy, onConfirm }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; body: ReactNode; action: string; danger?: boolean; busy?: boolean; onConfirm: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={title} width={400}>
      <div className="px-6 pt-2 pb-5 text-[13px] leading-5 text-muted">{body}</div>
      <div className="flex justify-end gap-2 border-t border-line px-6 py-4">
        <Button onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant={danger ? "danger" : "primary"} disabled={busy} onClick={onConfirm} autoFocus>{action}</Button>
      </div>
    </Sheet>
  );
}

/** A code just issued, with Copy. It's shown once: closing the card forgets it. */
export function CodeReveal({ code, note }: { code: string; note?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mx-6 mb-6 mt-3 rounded-[14px] bg-sunk p-4">
      <div className="flex items-center justify-between gap-3">
        <code className="select-all font-mono text-[22px] font-medium tracking-[0.04em]">{code}</code>
        <Button
          variant="primary"
          onClick={() => navigator.clipboard.writeText(code).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1600)))}
          aria-label="Copy code"
        >
          {copied ? <Check weight="bold" /> : <Copy weight="bold" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="mt-2 text-[12px] text-faint">{note ?? "Shown once"}</p>
    </div>
  );
}
