import { Desktop } from "@phosphor-icons/react";
import { clsx } from "clsx";
import { useState } from "react";
import { toast } from "sonner";
import type { Issued, Overview, Person } from "../../shared/types.ts";
import { CodeReveal, Confirm, Sheet } from "../components/dialog.tsx";
import { Button, Card, Dot, Empty, Loading, Meter, Pill } from "../components/ui.tsx";
import { ApiError, describe, post, useResource } from "../lib/api.ts";
import { ago, date, dollars } from "../lib/format.ts";

const ONLINE_MS = 10 * 60_000;
const TIER_TONE = { developer: "violet", member: "blue", none: "neutral" } as const;

export function PeopleView() {
  const { data, error, reload } = useResource<{ people: Person[] }>("/api/people");
  const { data: overview } = useResource<Overview>("/api/overview");
  const [open, setOpen] = useState<string>();
  if (!data) return <Loading error={error} retry={reload} />;
  const cap = overview?.caps.home ?? 200;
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
                    <span className="text-faint">{row.installs.length === 1 ? "1 Mac" : `${row.installs.length} Macs`}</span>
                  </div>
                </td>
                <td>{row.revoked ? <Pill tone="red">Revoked</Pill> : row.tier ? <Pill tone={TIER_TONE[row.tier]}>{row.owner ? "Owner" : row.tier[0].toUpperCase() + row.tier.slice(1)}</Pill> : <Pill>—</Pill>}</td>
                <td className="text-muted">{ago(row.lastSeen, now)}</td>
                <td>
                  <div className="flex items-center gap-3 pr-4">
                    <span className="w-12 shrink-0">{dollars(row.centsToday)}</span>
                    {!row.owner && <Meter value={row.centsToday} max={cap} className="w-full" />}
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
      {person && <PersonCard key={person.id} person={person} cap={cap} onClose={() => setOpen(undefined)} onChanged={reload} />}
    </Card>
  );
}

function PersonCard({ person, cap, onClose, onChanged }: { person: Person; cap: number; onClose: () => void; onChanged: () => void }) {
  const [open, setOpen] = useState(true);
  const [confirm, setConfirm] = useState<"revoke" | { short: string }>();
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<Issued>();
  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setTimeout(onClose, 150);
  };
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.success(await work());
      onChanged();
      setConfirm(undefined);
    } catch (error) {
      toast.error(describe(error));
      onChanged();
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
            <div className="mb-1.5 flex justify-between text-[11px] text-muted"><span>Daily cap</span><span>{dollars(person.centsToday)} of {dollars(cap)}</span></div>
            <Meter value={person.centsToday} max={cap} />
          </div>
        )}
        <h3 className="px-6 pt-5 pb-2 text-[12px] font-medium text-muted">Macs</h3>
        <ul className="mx-6 divide-y divide-line rounded-[14px] border border-line">
          {person.installs.length ? person.installs.map((install) => (
            <li key={install.short} className="flex items-center gap-3 px-4 py-3 text-[13px]">
              <Desktop className="shrink-0 text-muted" size={18} />
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[12px]">{install.short}</div>
                <div className="text-[12px] text-muted">
                  {[install.version && `v${install.version}`, `since ${date(install.at)}`, install.lastSeen && `seen ${ago(install.lastSeen)}`].filter(Boolean).join(" · ")}
                </div>
              </div>
              <Button onClick={() => setConfirm({ short: install.short })}>Sign out</Button>
            </li>
          )) : <li className="px-4 py-3 text-[13px] text-faint">None signed in</li>}
        </ul>
        <div className="mt-5 flex justify-end gap-2 border-t border-line px-6 py-4">
          {person.owner ? (
            <Button variant="primary" disabled={busy} onClick={() => run(async () => (setIssued(await post<Issued>("/api/owner-code")), "Code ready"))}>Add a Mac</Button>
          ) : (
            <Button variant="danger" onClick={() => setConfirm("revoke")}>{person.revoked ? "Revoke again" : "Revoke and delete data"}</Button>
          )}
        </div>
      </Sheet>

      <Confirm
        open={confirm === "revoke"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title={`Revoke ${person.name}?`}
        body="Signs out every Mac, turns the code off and deletes their home: connected apps, memory and history. This can't be undone."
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
        open={typeof confirm === "object"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title="Sign out this Mac?"
        body={<>Mac <span className="font-mono">{typeof confirm === "object" ? confirm.short : ""}</span> loses its access and needs a new code to come back.</>}
        action="Sign out"
        danger
        busy={busy}
        onConfirm={() => typeof confirm === "object" && run(async () => (await post(`/api/homes/${person.id}/installs/${confirm.short}/revoke`), "Signed out"))}
      />
      <Sheet open={!!issued} onOpenChange={(next) => !next && setIssued(undefined)} title="Add a Mac to your home">
        {issued && <CodeReveal code={issued.code} note={issued.expires ? `Shown once · expires ${new Date(issued.expires).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" })}` : undefined} />}
      </Sheet>
    </>
  );
}
