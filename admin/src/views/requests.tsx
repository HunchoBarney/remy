import { LockSimple, X } from "@phosphor-icons/react";
import { clsx } from "clsx";
import { useState } from "react";
import type { RequestDetail, RequestRow } from "../../shared/types.ts";
import { Sheet } from "../components/dialog.tsx";
import { Card, Empty, Loading, Pill } from "../components/ui.tsx";
import { useResource } from "../lib/api.ts";
import { ago, dollars, time } from "../lib/format.ts";
import { go, useRoute } from "../lib/route.ts";

export const OUTCOME = { ok: ["Done", "green"], failed: ["Failed", "red"], stopped: ["Stopped", "neutral"] } as const;
export const reasonLabel = (reason: string) => reason.replace(/_/g, " ");
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const SHOWS = [["problems", "Problems"], ["all", "All"], ["failed", "Failed"], ["stopped", "Stopped"]] as const;

export function RequestsView() {
  const { params } = useRoute();
  const filter = Object.fromEntries(["outcome", "app", "reason", "home", "since"].map((key) => [key, params.get(key) ?? undefined])) as Record<string, string | undefined>;
  const show = filter.outcome ?? "problems";
  const query = new URLSearchParams(Object.entries({ ...filter, outcome: show === "all" ? undefined : show }).filter((entry): entry is [string, string] => !!entry[1])).toString();
  const { data, error, reload } = useResource<{ requests: RequestRow[] | null }>(`/api/requests?${query}`);
  const [open, setOpen] = useState<{ id: string; home: string }>();
  const set = (changes: Record<string, string | undefined>) => go("requests", { ...filter, outcome: show, ...changes });
  const person = data?.requests?.find((row) => row.home === filter.home)?.person;

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 px-5 pt-4 pb-3">
        <div className="flex rounded-full bg-sunk p-0.5" role="radiogroup" aria-label="Show">
          {SHOWS.map(([value, label]) => (
            <button key={label} type="button" role="radio" aria-checked={show === value} onClick={() => set({ outcome: value })}
              className={clsx("h-7 rounded-full px-3 text-[12px] font-medium transition-colors duration-150", show === value ? "bg-raised text-fg shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-line" : "text-muted hover:text-fg")}>
              {label}
            </button>
          ))}
        </div>
        {[["app", filter.app], ["reason", filter.reason && reasonLabel(filter.reason)], ["home", filter.home && (person ?? "One tester")], ["since", filter.since && "Since yesterday"]].map(([key, label]) => label && (
          <button key={key} type="button" onClick={() => set({ [key as string]: undefined })} className="inline-flex h-7 items-center gap-1.5 rounded-full bg-ok/12 px-3 text-[12px] font-medium text-ok transition-opacity hover:opacity-80">
            {label}<X size={11} weight="bold" aria-label="Clear" />
          </button>
        ))}
        {data?.requests && <span className="ml-auto text-[12px] text-muted">{data.requests.length === 200 ? "Newest 200" : data.requests.length}</span>}
      </div>
      {!data ? <div className="px-5 pb-5"><Loading error={error} retry={reload} /></div> : data.requests === null ? <Empty>Not reported by the brain yet</Empty> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-[13px]">
            <thead className="text-[12px] text-muted">
              <tr className="border-y border-line [&>th]:py-2.5 [&>th]:font-medium">
                <th className="pl-5">When</th><th>Tester</th><th>App</th><th>Outcome</th><th className="text-right">Steps</th><th className="text-right">Time</th><th className="pr-5 text-right">Cost</th>
              </tr>
            </thead>
            <tbody>
              {data.requests.map((row) => {
                const [label, tone] = OUTCOME[row.outcome];
                return (
                  <tr key={row.id} tabIndex={0} onClick={() => setOpen({ id: row.id, home: row.home })} onKeyDown={(event) => (event.key === "Enter" || event.key === " ") && (event.preventDefault(), setOpen({ id: row.id, home: row.home }))}
                    className="cursor-default border-b border-line transition-colors duration-100 last:border-0 hover:bg-sunk/70 focus-visible:bg-sunk">
                    <td className="py-2.5 pl-5 text-muted" title={time(row.at)}>{ago(row.at)}</td>
                    <td>{row.person}</td>
                    <td>{row.app}</td>
                    <td><span className="flex items-center gap-2"><Pill tone={tone}>{label}</Pill>{row.reason && <span className="text-muted">{reasonLabel(row.reason)}</span>}{row.attached && <Pill tone="violet">feedback</Pill>}</span></td>
                    <td className="text-right">{row.steps}</td>
                    <td className="text-right">{seconds(row.ms)}</td>
                    <td className="pr-5 text-right">{dollars(row.cents)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!data.requests.length && <Empty>Nothing here</Empty>}
        </div>
      )}
      {open && <RequestCard key={`${open.home} ${open.id}`} id={open.id} home={open.home} onClose={() => setOpen(undefined)} />}
    </Card>
  );
}

/** One request: its steps with their timings, where it failed and why, and its words only if the tester attached it to feedback. */
export function RequestCard({ id, home, onClose }: { id: string; home?: string; onClose: () => void }) {
  const { data, error, reload } = useResource<RequestDetail>(`/api/requests/${encodeURIComponent(id)}${home ? `?home=${encodeURIComponent(home)}` : ""}`);
  const [open, setOpen] = useState(true);
  const close = (next: boolean) => (setOpen(next), !next && setTimeout(onClose, 150));
  const longest = Math.max(1, ...(data?.stepList ?? []).map((step) => step.ms));
  return (
    <Sheet open={open} onOpenChange={close} title={data ? <span className="flex items-center gap-2">{data.app}<Pill tone={OUTCOME[data.outcome][1]}>{OUTCOME[data.outcome][0]}</Pill></span> : "Request"} width={540}>
      {!data ? <div className="p-6"><Loading error={error} retry={reload} /></div> : (
        <>
          <div className="px-6 pt-1 text-[13px] text-muted">{[data.person, time(data.at), seconds(data.ms), dollars(data.cents)].join(" · ")}</div>
          {data.text ? (
            <blockquote className="mx-6 mt-4 rounded-[14px] bg-sunk px-4 py-3 text-[14px] leading-[21px]">
              <p className="whitespace-pre-wrap break-words">{data.text}</p>
              {data.feedbackId && <button type="button" className="mt-1.5 text-[12px] font-medium text-ok" onClick={() => go("inbox", { id: data.feedbackId })}>From feedback</button>}
            </blockquote>
          ) : (
            <p className="mx-6 mt-4 flex items-center gap-1.5 text-[12px] text-faint"><LockSimple size={13} />Words private</p>
          )}
          <ol className="mx-6 mt-4 mb-6 grid gap-1">
            {data.stepList.map((step, n) => (
              <li key={n} className={clsx("grid grid-cols-[20px_1fr_120px_52px] items-center gap-3 rounded-[10px] px-2 py-2 text-[13px]", !step.ok && "bg-bad/8")}>
                <span className="text-[11px] text-faint">{n + 1}</span>
                <span className="min-w-0">
                  <span className="font-mono text-[12px]">{step.tool}</span>
                  {step.error && <span className="ml-2 text-bad">{reasonLabel(step.error)}</span>}
                </span>
                <span className="h-1.5 rounded-full bg-sunk"><span className={clsx("block h-full rounded-full", step.ok ? "bg-ok/70" : "bg-bad")} style={{ width: `${(step.ms / longest) * 100}%` }} /></span>
                <span className="text-right text-muted">{step.ms} ms</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </Sheet>
  );
}
