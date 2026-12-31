import { ArrowsLeftRight, CircleDashed, Desktop, DeviceMobile, Laptop, Television } from "@phosphor-icons/react";
import { clsx } from "clsx";
import { useState } from "react";
import { toast } from "sonner";
import { type RegistrationResponseJSON, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { ApprovalKey, Approvals, DeviceKind, Funnel, Issued, Overview, Person, Plan, PlanSync, Relink } from "../../shared/types.ts";
import { ApprovalPasskeys, CeremonySheet } from "../components/approvals.tsx";
import { CodeReveal, Confirm, Sheet } from "../components/dialog.tsx";
import { Button, Card, Dot, Empty, Loading, Meter, Pill } from "../components/ui.tsx";
import { ApiError, describe, post, useResource } from "../lib/api.ts";
import { ago, date, dollars } from "../lib/format.ts";
import { go, useRoute } from "../lib/route.ts";

const JOURNEY = [["installed", "Installed"], ["onboarded", "Set up"], ["firstRequest", "First request"], ["day2", "Back day 2"], ["day7", "Back day 7"]] as const;
const PLANS: [Plan | null, string][] = [[null, "Beta"], ["standard", "Standard"], ["pro", "Pro"], ["max", "Max"]];
const EXTRA = [100, 200, 500];
const KINDS: [DeviceKind | null, string][] = [[null, "Pin on first connect"], ["mac", "Mac"], ["windows", "PC"], ["ios", "iPhone"], ["tv", "TV"]];
const INSTALL = /^[0-9a-f]{64}$/;
const KIND_ICON = { mac: Laptop, windows: Desktop, ios: DeviceMobile, tv: Television } as const;

function KindIcon({ kind }: { kind?: DeviceKind }) {
  const Icon = kind ? KIND_ICON[kind] : CircleDashed;
  return <Icon className="shrink-0 text-muted" size={18} role="img" aria-label={KINDS.find(([value]) => value === kind)?.[1] ?? "Kind not pinned yet"} />;
}

/** Five dots: installed, set up, first request, back on day 2, back on day 7. Hollow where it hasn't happened, faint where it's too soon to tell. */
function JourneyDots({ journey }: { journey?: Funnel["people"][number] }) {
  if (!journey) return <span className="text-faint">—</span>;
  return (
    <span className="flex items-center gap-1" aria-label={JOURNEY.filter(([key]) => journey[key]).map(([, label]) => label).join(", ") || "Invited"}>
      {JOURNEY.map(([key, label]) => {
        const value = journey[key];
        return <span key={key} title={label} className={clsx("size-2 rounded-full", value ? (key.startsWith("day") ? "bg-spend" : "bg-ok") : value === false ? "ring-1 ring-bad/60" : "ring-1 ring-line")} />;
      })}
    </span>
  );
}

const ONLINE_MS = 10 * 60_000;
const TIER_TONE = { developer: "violet", member: "blue", none: "neutral" } as const;

export function PeopleView() {
  const { data, error, reload } = useResource<{ people: Person[] }>("/api/people");
  const { data: overview } = useResource<Overview>("/api/overview");
  const { data: funnel } = useResource<{ funnel: Funnel | null }>("/api/funnel");
  const { params } = useRoute();
  const [issued, setIssued] = useState<Issued & { title: string }>();
  const open = params.get("id") ?? undefined;
  const setOpen = (id?: string) => go("people", { id });
  if (!data) return <Loading error={error} retry={reload} />;
  const cap = overview?.caps.home;
  const person = data.people.find((row) => row.id === open);
  const now = Date.now();

  return (
    <Card>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-[13px]">
          <thead className="text-[12px] text-muted">
            <tr className="border-b border-line">
              <th className="py-3 pl-5 font-medium">Person</th>
              <th className="font-medium">Tier</th>
              <th className="font-medium">Journey</th>
              <th className="font-medium">Last seen</th>
              <th className="w-40 font-medium">Today</th>
              <th className="text-right font-medium">Month</th>
              <th className="text-right font-medium">Apps</th>
              <th className="pr-5 text-right font-medium">Requests, 7 d</th>
            </tr>
          </thead>
          <tbody>
            {data.people.map((row) => (
              <tr
                key={row.id}
                tabIndex={0}
                onClick={() => setOpen(row.id)}
                onKeyDown={(event) => (event.key === "Enter" || event.key === " ") && (event.preventDefault(), setOpen(row.id))}
                className={clsx("cursor-default border-b border-line transition-colors duration-100 last:border-0 hover:bg-sunk/70 focus-visible:bg-sunk", row.revoked && "text-faint")}
              >
                <td className="py-3 pl-5">
                  <div className="flex items-center gap-2.5">
                    <Dot live={!row.revoked && !!row.lastSeen && now - row.lastSeen < ONLINE_MS} />
                    <span className="font-medium">{row.name}</span>
                    <span className="text-faint">{row.installs.length === 1 ? "1 device" : `${row.installs.length} devices`}</span>
                  </div>
                </td>
                <td>{row.revoked ? <Pill tone="red">Revoked</Pill> : row.plan ? <Pill tone="violet">{row.plan.name[0].toUpperCase() + row.plan.name.slice(1)} · {row.plan.percent}%</Pill> : row.tier ? <Pill tone={TIER_TONE[row.tier]}>{row.owner ? "Owner" : row.tier[0].toUpperCase() + row.tier.slice(1)}</Pill> : <Pill>—</Pill>}</td>
                <td><JourneyDots journey={funnel?.funnel?.people.find((journey) => journey.id === row.id)} /></td>
                <td className="text-muted">{ago(row.lastSeen, now)}</td>
                <td>
                  <div className="flex items-center gap-3 pr-4">
                    <span className="w-12 shrink-0">{dollars(row.centsToday)}</span>
                    {!row.owner && !row.plan && cap !== undefined && <Meter value={row.centsToday} max={cap + (row.extraToday ?? 0)} className="w-full" />}
                  </div>
                </td>
                <td className="text-right">{row.centsMonth === null ? "—" : dollars(row.centsMonth)}</td>
                <td className="text-right">{row.apps ?? "—"}</td>
                <td className="pr-5 text-right">{row.requestsWeek ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!data.people.length && <Empty>No one yet</Empty>}
      </div>
      {person && (
        <PersonCard key={person.id} person={person} cap={cap} onClose={() => setOpen(undefined)} onChanged={reload}
          onIssued={(code) => setIssued({ ...code, title: person.owner ? "Add a Mac to your home" : `New code for ${person.name}` })} />
      )}
      <Sheet open={!!issued} onOpenChange={(next) => !next && setIssued(undefined)} title={issued?.title ?? ""}>
        {issued && <CodeReveal code={issued.code} note={issued.expires ? `Shown once · expires ${new Date(issued.expires).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" })}` : undefined} />}
      </Sheet>
    </Card>
  );
}

function PersonCard({ person, cap, onClose, onChanged, onIssued }: { person: Person; cap?: number; onClose: () => void; onChanged: () => void; onIssued: (code: Issued) => void }) {
  const [open, setOpen] = useState(true);
  const [confirm, setConfirm] = useState<"revoke" | "reissue" | { short: string }>();
  const [busy, setBusy] = useState(false);
  const [bind, setBind] = useState("");
  const [kind, setKind] = useState<DeviceKind | null>(null);
  const approvals = useResource<Approvals | null>("/api/approvals");
  const relinks = useResource<{ relinks: Relink[] | null }>(`/api/relinks?home=${encodeURIComponent(person.id)}`);
  const [trusting, setTrusting] = useState<ApprovalKey>();
  const [adding, setAdding] = useState(false);
  const [endorsing, setEndorsing] = useState<{ nonce: string; response: RegistrationResponseJSON }>();
  const [removing, setRemoving] = useState<string>();
  const keyOf = (short: string) => approvals.data?.keys.find((key) => key.home === person.id && key.short === short);
  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setTimeout(onClose, 150);
  };
  const run = async (work: () => Promise<string | { warning: string }>) => {
    setBusy(true);
    try {
      const result = await work();
      if (typeof result === "string") toast.success(result);
      else toast.warning(result.warning);
      onChanged();
      relinks.reload();
      setConfirm(undefined);
    } catch (error) {
      toast.error(describe(error));
      onChanged();
      relinks.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Sheet open={open} onOpenChange={close} title={<span className="flex items-center gap-2">{person.name}{person.revoked && <Pill tone="red">Revoked</Pill>}</span>} width={520}>
        <div className="grid grid-cols-4 gap-2 px-6 pt-4">
          {[
            ["Today", dollars(person.centsToday)],
            ["Month", person.centsMonth === null ? "—" : dollars(person.centsMonth)],
            ["Apps", person.apps ?? "—"],
            ["Requests, 7 d", person.requestsWeek ?? "—"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-[12px] bg-sunk px-3 py-2.5">
              <div className="text-[11px] text-muted">{label}</div>
              <div className="mt-0.5 text-[17px] font-semibold tracking-[-0.01em]">{value}</div>
            </div>
          ))}
        </div>
        {!person.owner && (
          <div className="px-6 pt-3">
            {!person.plan && cap !== undefined && (
              <>
                <div className="mb-1.5 flex justify-between text-[11px] text-muted">
                  <span>Beta cap · whole-day spend{person.extraToday ? ` · +${dollars(person.extraToday)} today` : ""}</span>
                  <span>{dollars(person.centsToday)} of {dollars(cap + (person.extraToday ?? 0))}</span>
                </div>
                <Meter value={person.centsToday} max={cap + (person.extraToday ?? 0)} />
              </>
            )}
            {!person.revoked && (
              <div className="mt-3 flex items-center gap-2">
                <span className="mr-auto text-[12px] text-muted">Extra beta allowance today</span>
                {EXTRA.map((cents) => (
                  <Button key={cents} disabled={busy || (person.extraToday ?? 0) + cents > 500}
                    onClick={() => run(async () => (await post(`/api/homes/${person.id}/allowance`, { cents }), `+${dollars(cents, 0)} for ${person.name} today`))}>
                    +{dollars(cents, 0)}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
        {!person.owner && !person.revoked && (
          <div className="flex items-center gap-2 px-6 pt-3">
            <span className="mr-auto text-[12px] text-muted">Plan{person.plan ? ` · ${person.plan.percent}% used` : ""}</span>
            <div className="flex rounded-full bg-sunk p-0.5" role="radiogroup" aria-label="Plan">
              {PLANS.map(([plan, label]) => {
                const current = (person.plan?.name ?? null) === plan;
                return (
                  <button key={label} type="button" role="radio" aria-checked={current} disabled={busy || current}
                    onClick={() => run(async () => {
                      const { installs, failed } = await post<PlanSync>(`/api/accounts/${person.id}/plan`, { plan });
                      return failed
                        ? { warning: `${label} saved for ${person.name}, but ${failed} of ${installs + failed} devices couldn’t sync` }
                        : `${person.name} is on ${label}`;
                    })}
                    className={clsx("h-7 rounded-full px-3 text-[12px] font-medium transition-colors duration-150", current ? "bg-raised text-fg shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-line" : "text-muted hover:text-fg")}>
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <h3 className="px-6 pt-5 pb-2 text-[12px] font-medium text-muted">Devices</h3>
        <ul className="mx-6 divide-y divide-line rounded-[14px] border border-line">
          {person.installs.length ? person.installs.map((install) => {
            const key = keyOf(install.short);
            return (
            <li key={install.short} className="flex items-center gap-3 px-4 py-3 text-[13px]">
              <KindIcon kind={install.kind ?? key?.kind} />
              <div className="min-w-0 flex-1">
                <div className="text-[12px]">{key?.name && <span className="mr-2 text-[13px] font-medium">{key.name}</span>}<span className="font-mono">{install.short}</span></div>
                <div className="text-[12px] text-muted">
                  {[install.version && `v${install.version}`, `since ${date(install.at)}`, install.lastSeen && `seen ${ago(install.lastSeen)}`].filter(Boolean).join(" · ")}
                </div>
                {key && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={clsx("font-mono tracking-[0.06em]", key.trusted ? "text-[12px] text-muted" : "text-[15px] font-semibold")}>{key.fingerprint}</span>
                    <Pill tone={key.trusted ? "green" : "violet"}>{key.trusted ? "Key trusted" : "Key waiting"}</Pill>
                  </div>
                )}
              </div>
              {key && !key.trusted && person.owner && <Button variant="primary" disabled={busy} onClick={() => setTrusting(key)}>Trust</Button>}
              <Button onClick={() => setConfirm({ short: install.short })}>Sign out</Button>
            </li>
            );
          }) : <li className="px-4 py-3 text-[13px] text-faint">None signed in</li>}
        </ul>
        {!!relinks.data?.relinks?.length && (
          <>
            <h3 className="px-6 pt-5 pb-2 text-[12px] font-medium text-muted">Moved to a new device</h3>
            <ul className="mx-6 divide-y divide-line rounded-[14px] border border-line">
              {relinks.data.relinks.map((move) => (
                <li key={move.from + move.to} className="flex items-center gap-3 px-4 py-3 text-[13px]">
                  <ArrowsLeftRight className="shrink-0 text-muted" size={18} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-[12px]">{move.from} → {move.to}</div>
                    <div className="text-[12px] text-muted">{move.bound ? "New device signed in" : "New device signed out"} · moved {ago(move.at)}</div>
                  </div>
                  {move.bound && <Button disabled={busy} onClick={() => setConfirm({ short: move.to })}>Sign out</Button>}
                </li>
              ))}
            </ul>
            {!person.owner && !person.revoked && (
              <div className="mx-6 mt-2 flex items-center gap-3">
                <span className="mr-auto text-[12px] text-muted">Wasn't them? Sign out the new device, or make a new code to sign out every device.</span>
                <Button className="shrink-0" disabled={busy} onClick={() => setConfirm("reissue")}>New code</Button>
              </div>
            )}
          </>
        )}
        {person.owner && (
          <form className="px-6 pt-5" onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await post(`/api/installs/${bind}/owner`, { install: bind, ...(kind ? { kind } : {}) });
              setBind("");
              return "Added to your home";
            });
          }}>
            <h3 className="pb-2 text-[12px] font-medium text-muted">Add a device by its install</h3>
            <div className="flex gap-2">
              <input
                value={bind}
                maxLength={64}
                spellCheck={false}
                onChange={(event) => setBind(event.target.value.trim().toLowerCase())}
                placeholder="Install SHA-256"
                aria-label="Install SHA-256"
                className="h-9 min-w-0 flex-1 rounded-[10px] border border-line bg-bg px-3 font-mono text-[12px] outline-none transition-[border-color,box-shadow] focus:border-ok focus:shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-ok)_18%,transparent)]"
              />
              <Button type="submit" disabled={busy || !INSTALL.test(bind)}>Add</Button>
            </div>
            <div className="mt-2 flex w-fit rounded-full bg-sunk p-0.5" role="radiogroup" aria-label="Device kind">
              {KINDS.map(([value, label]) => (
                <button key={label} type="button" role="radio" aria-checked={kind === value} disabled={busy} onClick={() => setKind(value)}
                  className={clsx("h-7 rounded-full px-3 text-[12px] font-medium transition-colors duration-150", kind === value ? "bg-raised text-fg shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-line" : "text-muted hover:text-fg")}>
                  {label}
                </button>
              ))}
            </div>
          </form>
        )}
        {person.owner && approvals.data && (
          <ApprovalPasskeys passkeys={approvals.data.passkeys} busy={busy} onAdd={() => setAdding(true)}
            onRemove={setRemoving} />
        )}
        <div className="mt-5 flex justify-end gap-2 border-t border-line px-6 py-4">
          <Button className="mr-auto" onClick={() => go("requests", { home: person.id, outcome: "all" })}>Requests</Button>
          {person.owner ? (
            <Button variant="primary" disabled={busy} onClick={() => run(async () => (onIssued(await post<Issued>("/api/owner-code")), "Code ready"))}>Add a Mac</Button>
          ) : (
            <Button variant="danger" onClick={() => setConfirm("revoke")}>{person.revoked ? "Revoke again" : "Revoke and delete data"}</Button>
          )}
        </div>
      </Sheet>

      <Confirm
        open={confirm === "revoke"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title={`Revoke ${person.name}?`}
        body="Signs out every device, turns the code off and deletes their home: connected apps, memory and history. This can't be undone."
        action="Revoke and delete"
        danger
        busy={busy}
        onConfirm={() => run(async () => {
          const done = await post<{ installs: number; failed: number }>(`/api/accounts/${person.id}/revoke`);
          if (done.failed) throw new ApiError(502, "revoke_incomplete");
          return `${person.name} revoked`;
        })}
      />
      <Confirm
        open={confirm === "reissue"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title={`New code for ${person.name}?`}
        body="Signs out every device still in their home and turns the old code off. Their home and data stay, and their Mac takes the new code without reinstalling."
        action="Make new code"
        danger
        busy={busy}
        onConfirm={() => run(async () => (onIssued(await post<Issued>(`/api/accounts/${person.id}/reissue`)), "Code ready"))}
      />
      <Confirm
        open={typeof confirm === "object"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title="Sign out this device?"
        body={<>Device <span className="font-mono">{typeof confirm === "object" ? confirm.short : ""}</span> loses its access and needs a new code to come back.</>}
        action="Sign out"
        danger
        busy={busy}
        onConfirm={() => typeof confirm === "object" && run(async () => (await post(`/api/homes/${person.id}/installs/${confirm.short}/revoke`), "Signed out"))}
      />
      {trusting && (
        <CeremonySheet title="Trust this device's key" button="Trust with Touch ID" onClose={(done) => (setTrusting(undefined), done && approvals.reload())}
          begin={() => post<{ nonce: string; keySha256: string; fingerprint: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>(`/api/approvals/owner/${trusting.short}/options`)}
          finish={async ({ nonce, keySha256, options }) => {
            const response = await startAuthentication({ optionsJSON: options });
            await post(`/api/approvals/owner/${trusting.short}/trust`, { nonce, keySha256, response });
            return `${trusting.name ?? "The device"} is trusted`;
          }}>
          {(ready) => (
            <>
              <p className="text-center text-[13px] text-muted">Trust it only if {trusting.name ?? `device ${trusting.short}`} shows</p>
              <p className="text-center font-mono text-[28px] font-semibold leading-9 tracking-[0.08em]">
                {(ready?.fingerprint ?? "····-····-····-····").match(/[^-]+(?:-[^-]+)?/g)?.map((pair, n) => <span key={n} className="block">{pair}</span>)}
              </p>
              {ready && ready.fingerprint !== trusting.fingerprint && <p className="text-center text-[13px] text-bad">The device's key changed since this page loaded, compare it again</p>}
            </>
          )}
        </CeremonySheet>
      )}
      {adding && (
        <CeremonySheet title="Add a passkey" button="Create with Touch ID" onClose={(done) => (setAdding(false), done && approvals.reload())}
          begin={() => post<{ nonce: string; endorse: boolean; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("/api/approvals/passkey-options")}
          finish={async ({ nonce, endorse, options }) => {
            const response = await startRegistration({ optionsJSON: options });
            if (endorse) return void setEndorsing({ nonce, response });
            await post("/api/approvals/passkeys", { nonce, response });
            return "Passkey added";
          }}>
          <p className="text-center text-[13px] text-muted">The brain checks this passkey itself, and only it can trust your devices' approval keys.</p>
        </CeremonySheet>
      )}
      {endorsing && (
        <CeremonySheet title="Confirm the new passkey" button="Confirm with Touch ID" onClose={(done) => (setEndorsing(undefined), done && approvals.reload())}
          begin={() => post<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/approvals/passkey-endorse-options",
            { nonce: endorsing.nonce, credential: endorsing.response.id, key: endorsing.response.response.publicKey })}
          finish={async ({ options }) => {
            const assertion = await startAuthentication({ optionsJSON: options });
            await post("/api/approvals/passkeys", { nonce: endorsing.nonce, response: endorsing.response, assertion });
            return "Passkey added";
          }}>
          <p className="text-center text-[13px] text-muted">Approve it with a passkey you already use for trusting devices.</p>
        </CeremonySheet>
      )}
      {removing && (
        <CeremonySheet title="Remove this passkey" button="Remove with Touch ID" onClose={(done) => (setRemoving(undefined), done && approvals.reload())}
          begin={() => post<{ nonce: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/approvals/passkeys/remove-options", { credential: removing })}
          finish={async ({ nonce, options }) => {
            const response = await startAuthentication({ optionsJSON: options });
            await post("/api/approvals/passkeys/remove", { credential: removing, nonce, response });
            return "Passkey removed";
          }}>
          <p className="text-center text-[13px] text-muted">Sign with any passkey for trusting devices, this one included.</p>
          <p className="font-mono text-[13px]">{removing.slice(0, 16)}</p>
        </CeremonySheet>
      )}
    </>
  );
}
