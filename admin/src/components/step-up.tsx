import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Fingerprint } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { ApiError, describe, onStepUp, post, type StepUpFor } from "../lib/api.ts";
import { Sheet } from "./dialog.tsx";
import { Button } from "./ui.tsx";

type Options = { register: boolean; label: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] & Parameters<typeof startRegistration>[0]["optionsJSON"] };
const REGISTERED = "remy-admin-passkey";
const ACTIONS: Record<string, string> = {
  "invite.issue": "Issue an invite", "invite.reissue": "Make a new code", "account.revoke": "Revoke and delete data",
  "install.revoke": "Sign out a device", "owner.code": "Add a Mac to your home", "install.owner": "Add a device to your home",
  "approvals.passkey.add": "Add a passkey for trusting devices", "approvals.passkey.remove": "Remove a passkey for trusting devices", "approvals.key.trust": "Trust a device's key", "home.allowance": "Give extra allowance today", "account.plan": "Change plan",
};

/**
 * Touch ID before any change. The challenge is fetched as the card opens, so the press goes straight to
 * WebAuthn while the click still counts as the person's gesture (Safari requires it).
 */
export function StepUpSheet() {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Options>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [what, setWhat] = useState<StepUpFor>();
  const [code, setCode] = useState<string>();
  const pending = useRef<{ resolve: () => void; reject: (error: Error) => void }>(undefined);
  const fetchOptions = (target: StepUpFor, enroll?: string) =>
    post<Options>("/api/passkey/options", { ...target, registered: localStorage.getItem(REGISTERED) === "1", ...(enroll ? { enroll } : {}) }).then(setOptions, (failure) => {
      if (failure instanceof ApiError && failure.code === "enroll_required") setCode((now) => now ?? "");
      setError(describe(failure));
    });

  useEffect(() => {
    onStepUp((target) => new Promise<void>((resolve, reject) => {
      pending.current = { resolve, reject };
      setWhat(target);
      setError(undefined);
      setOptions(undefined);
      setCode(undefined);
      setOpen(true);
      fetchOptions(target);
    }));
  }, []);

  const finish = (outcome?: Error) => {
    setOpen(false);
    const settle = pending.current;
    pending.current = undefined;
    if (outcome) settle?.reject(outcome);
    else settle?.resolve();
  };

  const confirm = async () => {
    if (!options) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = options.register ? await startRegistration({ optionsJSON: options.options }) : await startAuthentication({ optionsJSON: options.options });
      await post("/api/passkey/verify", { response });
      if (options.register) localStorage.setItem(REGISTERED, "1");
      finish();
    } catch (failure) {
      setError(failure instanceof ApiError ? describe(failure) : "Touch ID was cancelled");
      if (what) fetchOptions(what, code || undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={(next) => !next && finish(new ApiError(401, "cancelled"))} title={options?.register ? "Set up Touch ID" : "Confirm with Touch ID"} width={380}>
      <div className="flex flex-col items-center gap-4 px-6 pt-5 pb-6">
        <span className="grid size-16 place-items-center rounded-full bg-sunk"><Fingerprint size={34} weight="light" className="text-ok" /></span>
        {what && <p className="text-center text-[14px] font-medium">{options?.label ?? ACTIONS[what.action] ?? what.action}</p>}
        {error && <p className="text-[13px] text-bad">{error}</p>}
        {code !== undefined && !options ? (
          <form className="flex w-full flex-col gap-3" onSubmit={(event) => (event.preventDefault(), setError(undefined), what && fetchOptions(what, code))}>
            <input aria-label="Setup code" value={code} onChange={(event) => setCode(event.target.value)} autoFocus autoComplete="off" spellCheck={false}
              placeholder="Setup code" className="h-10 rounded-[10px] bg-sunk px-3 font-mono text-[13px] outline-none" />
            <Button variant="primary" className="w-full" type="submit" disabled={!code}>Next</Button>
          </form>
        ) : (
          <Button variant="primary" className="w-full" disabled={!options || busy} onClick={confirm} autoFocus>
            {options?.register ? "Set up" : "Continue"}
          </Button>
        )}
        {options && !options.register && (
          <button type="button" className="text-[12px] text-muted hover:text-ink" onClick={() => (setOptions(undefined), setCode(""))}>Lost your passkey? Use a setup code</button>
        )}
      </div>
    </Sheet>
  );
}
