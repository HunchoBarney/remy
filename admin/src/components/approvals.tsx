import { Fingerprint } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import type { ApprovalPasskey } from "../../shared/types.ts";
import { ApiError, describe } from "../lib/api.ts";
import { date } from "../lib/format.ts";
import { Sheet } from "./dialog.tsx";
import { Button } from "./ui.tsx";

/**
 * One passkey ceremony with the brain. Its challenge is fetched as the card opens, so the press goes straight to
 * WebAuthn while the click still counts as the person's gesture (Safari requires it). Sending the result asks for
 * the dashboard's own Touch ID step-up as well.
 */
export function CeremonySheet<T>({ title, button, begin, finish, onClose, children }: {
  title: string; button: string; begin: () => Promise<T>; finish: (ready: T) => Promise<string | undefined>; onClose: (done: boolean) => void; children?: ReactNode | ((ready?: T) => ReactNode);
}) {
  const [open, setOpen] = useState(true);
  const [ready, setReady] = useState<T>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = () => begin().then((made) => (setReady(made), setError(undefined)), (failure) => setError(describe(failure)));
  useEffect(() => void load(), []);
  const close = (done: boolean) => (setOpen(false), setTimeout(() => onClose(done), 150));
  const press = async () => {
    if (!ready) return;
    setBusy(true);
    setError(undefined);
    try {
      const said = await finish(ready);
      if (said) toast.success(said);
      close(true);
    } catch (failure) {
      setError(failure instanceof ApiError ? describe(failure) : "Touch ID was cancelled");
      setReady(undefined);
      void load();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet open={open} onOpenChange={(next) => !next && close(false)} title={title} width={400}>
      <div className="flex flex-col items-center gap-4 px-6 pt-5 pb-6">
        <span className="grid size-16 place-items-center rounded-full bg-sunk"><Fingerprint size={34} weight="light" className="text-ok" /></span>
        {typeof children === "function" ? children(ready) : children}
        {error && <p className="text-center text-[13px] text-bad">{error}</p>}
        <Button variant="primary" className="w-full" disabled={!ready || busy} onClick={press} autoFocus>{button}</Button>
      </div>
    </Sheet>
  );
}

/** The passkeys the brain accepts when the owner trusts a device's approval key. */
export function ApprovalPasskeys({ passkeys, busy, onAdd, onRemove }: { passkeys: ApprovalPasskey[]; busy: boolean; onAdd: () => void; onRemove: (credential: string) => void }) {
  return (
    <section className="px-6 pt-5">
      <div className="flex items-center pb-2">
        <h3 className="mr-auto text-[12px] font-medium text-muted">Passkeys for trusting devices</h3>
        <Button disabled={busy} onClick={onAdd}>Add passkey</Button>
      </div>
      {passkeys.length ? (
        <ul className="divide-y divide-line rounded-[14px] border border-line">
          {passkeys.map((passkey) => (
            <li key={passkey.credential} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
              <Fingerprint className="shrink-0 text-muted" size={18} />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[12px]">{passkey.credential.slice(0, 16)}</div>
                <div className="text-[12px] text-muted">{[`added ${date(passkey.at)}`, ...passkey.transports].join(" · ")}</div>
              </div>
              <Button disabled={busy} onClick={() => onRemove(passkey.credential)}>Remove</Button>
            </li>
          ))}
        </ul>
      ) : <p className="text-[12px] text-faint">None yet. Add one to trust your devices' approval keys.</p>}
    </section>
  );
}
