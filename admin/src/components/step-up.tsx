import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Fingerprint } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { ApiError, describe, onStepUp, post, type StepUpFor } from "../lib/api.ts";
import { Sheet } from "./dialog.tsx";
import { Button } from "./ui.tsx";

type Options = { register: boolean; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] & Parameters<typeof startRegistration>[0]["optionsJSON"] };
const REGISTERED = "remy-admin-passkey";
const ACTIONS: Record<string, string> = {
  "invite.issue": "Issue an invite", "invite.reissue": "Make a new code", "account.revoke": "Revoke and delete data",
  "install.revoke": "Sign out a Mac", "owner.code": "Add a Mac to your home", "home.allowance": "Give extra allowance today", "account.plan": "Change plan",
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
  const pending = useRef<{ resolve: () => void; reject: (error: Error) => void }>(undefined);
  const fetchOptions = (target: StepUpFor) =>
    post<Options>("/api/passkey/options", { ...target, registered: localStorage.getItem(REGISTERED) === "1" }).then(setOptions, (failure) => setError(describe(failure)));

  useEffect(() => {
    onStepUp((target) => new Promise<void>((resolve, reject) => {
      pending.current = { resolve, reject };
      setWhat(target);
      setError(undefined);
      setOptions(undefined);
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
      if (what) fetchOptions(what);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={(next) => !next && finish(new ApiError(401, "cancelled"))} title={options?.register ? "Set up Touch ID" : "Confirm with Touch ID"} width={380}>
      <div className="flex flex-col items-center gap-4 px-6 pt-5 pb-6">
        <span className="grid size-16 place-items-center rounded-full bg-sunk"><Fingerprint size={34} weight="light" className="text-ok" /></span>
        {what && <p className="text-center text-[13px] text-muted">{ACTIONS[what.action] ?? what.action}</p>}
        {error && <p className="text-[13px] text-bad">{error}</p>}
        <Button variant="primary" className="w-full" disabled={!options || busy} onClick={confirm} autoFocus>
          {options?.register ? "Set up" : "Continue"}
        </Button>
      </div>
    </Sheet>
  );
}
