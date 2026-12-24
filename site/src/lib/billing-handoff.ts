import { isBillingCode } from "./staging-billing";

let code: string | undefined;

export function captureBillingHandoff() {
  const { pathname, hash, search } = window.location;
  if (pathname !== "/billing" || (!hash && !search)) return;
  window.history.replaceState(null, "", pathname);
  const candidate = hash.slice(1);
  if (isBillingCode(candidate)) code = candidate;
}

export function hasBillingHandoff() {
  return code !== undefined;
}

export function takeBillingHandoff() {
  const handoff = code;
  code = undefined;
  return handoff;
}
