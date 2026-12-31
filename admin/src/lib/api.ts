import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { Session } from "../../shared/types.ts";

let session: Promise<Session> | undefined;

export function getSession(fresh = false): Promise<Session> {
  if (!session || fresh) session = get<Session>("/api/session");
  return session;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly body: Record<string, unknown> = {}) {
    super(code);
  }
}

async function read<T>(reply: Response): Promise<T> {
  const body = (await reply.json().catch(() => ({}))) as { error?: string };
  if (!reply.ok) throw new ApiError(reply.status, body.error ?? `http_${reply.status}`, body);
  return body as T;
}

export async function get<T>(path: string): Promise<T> {
  return read<T>(await fetch(path, { credentials: "same-origin", headers: { accept: "application/json" } }));
}

export type StepUpFor = { action: string; target: string; body: unknown };
type StepUp = (what: StepUpFor) => Promise<void>;
let stepUp: StepUp = () => Promise.reject(new ApiError(401, "step_up"));
/** The Touch ID sheet registers itself here; an action the server refuses for want of a grant waits on it, then runs again. */
export const onStepUp = (handler: StepUp) => (stepUp = handler);

/**
 * An action: JSON with the session's CSRF token, retried once with a fresh token if the Access session rolled
 * over, and once more after Touch ID when it needs a step-up.
 */
export async function post<T>(path: string, body: unknown = {}): Promise<T> {
  try {
    return await send<T>(path, body);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "step_up") throw error;
    await stepUp({ action: String(error.body.action ?? ""), target: String(error.body.target ?? ""), body });
    return send<T>(path, body);
  }
}

async function send<T>(path: string, body: unknown): Promise<T> {
  const reply = await postResponse(path, body);
  if (reply.headers.get("x-audit") === "incomplete") toast.warning("Done, but its audit entry is incomplete");
  return read<T>(reply);
}

async function postResponse(path: string, body: unknown): Promise<Response> {
  const send = async (fresh: boolean) =>
    fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": (await getSession(fresh)).csrf },
      body: JSON.stringify(body),
    });
  let reply = await send(false);
  if (reply.status === 403 && (await reply.clone().json().catch(() => ({}))).error === "csrf") reply = await send(true);
  return reply;
}

export async function downloadReservations() {
  const reply = await postResponse("/api/reservations.csv", {});
  if (!reply.ok) await read(reply);
  if (!/^text\/csv\b/i.test(reply.headers.get("content-type") ?? "")) throw new ApiError(503, "reservations_unavailable");
  const url = URL.createObjectURL(await reply.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = "launch-reservations.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function useResource<T>(path: string) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: unknown }>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    get<T>(path).then(
      (data) => live && setResult({ path, data }),
      (error: unknown) => live && setResult({ path, error }),
    );
    return () => {
      live = false;
    };
  }, [path, tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data: result?.path === path ? result.data : undefined, error: result?.path === path ? result.error : undefined, reload };
}

const MESSAGES: Record<string, string> = {
  forbidden: "Not signed in",
  csrf: "Session changed, try again",
  origin: "Refused: wrong origin",
  not_found: "Not found",
  not_on_brain_yet: "The brain doesn't have this yet",
  step_up: "Needs Touch ID",
  cancelled: "Cancelled",
  passkey: "Touch ID didn't verify",
  enroll_required: "Enter the setup code",
  owner_grant_off: "Off: turn on ADMIN_OWNER_GRANT with wrangler",
  kind_mismatch: "That device is already pinned as another kind",
  no_passkey: "Add a passkey for trusting devices first",
  no_pending_key: "That device has no key waiting",
  passkey_invalid: "The passkey didn't verify",
  passkey_unsupported: "This browser can't create that passkey",
  passkey_required: "Confirm it with a passkey you already have",
  last_passkey: "That's the last passkey for trusting devices, add another first",
  nonce_invalid: "That took too long, try again",
  key_changed: "The device's key changed, compare it again",
  allowance_max: "That's past today's most",
  audit_unavailable: "Audit log unavailable, nothing was done",
  revoked: "Already revoked",
  invalid: "Not accepted",
  wipe_failed: "Data not fully deleted, revoke again",
  revoke_incomplete: "Some devices weren't signed out, revoke again",
  not_deleted: "Revoked, but this brain can't delete data yet",
  keys_unavailable: "Couldn't reach jarvis-keys, try again",
  reservations_unavailable: "Launch reservations are unavailable",
  unavailable: "Brain unavailable",
};
export const describe = (error: unknown) => (error instanceof ApiError ? (MESSAGES[error.code] ?? error.code) : "Something went wrong");
