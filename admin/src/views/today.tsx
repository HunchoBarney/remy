import { ArrowDownRight, ArrowUpRight, CaretRight } from "@phosphor-icons/react";
import { clsx } from "clsx";
import { type ReactNode, useEffect } from "react";
import { Bar, BarChart, ResponsiveContainer } from "recharts";
import type { Attention, FailureGroup, Funnel, LiveRun, System } from "../../shared/types.ts";
import { Card, Empty, Loading, Meter, Pill } from "../components/ui.tsx";
import { useResource } from "../lib/api.ts";
import { ago, dollars } from "../lib/format.ts";
import { go } from "../lib/route.ts";
import { OUTCOME, reasonLabel } from "./requests.tsx";

const DAY_MS = 86_400_000;
const yesterday = () => String(Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS);

function Row({ onClick, children, aside }: { onClick: () => void; children: ReactNode; aside?: ReactNode }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="group flex w-full items-center gap-3 px-5 py-2.5 text-left text-[13px] transition-colors duration-100 hover:bg-sunk/70 focus-visible:bg-sunk">
        <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
        {aside && <span className="shrink-0 text-muted">{aside}</span>}
        <CaretRight size={12} className="shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5" />
      </button>
    </li>
  );
}

/** What to fix or do today, each row going straight to where it can be dealt with. */
export function NeedsAttention({ className }: { className?: string }) {
  const { data, error, reload } = useResource<Attention>("/api/attention");
  const quiet = data && !data.failures.length && !data.capped.length && !data.relinks.length && !data.newCrashes && !data.unreadFeedback;
  return (
    <Card title="Needs attention" aside="since yesterday" className={className}>
      {!data ? <div className="p-5"><Loading error={error} retry={reload} /></div> : quiet ? <Empty>Nothing needs you</Empty> : (
        <ul className="mt-2 mb-2">
          {data.failures.slice(0, 6).map((group) => (
            <Row key={`${group.app}${group.reason}${group.outcome}`} aside={`${group.count}×`} onClick={() => go("requests", { app: group.app, reason: group.reason, outcome: group.outcome, since: yesterday() })}>
              <Pill tone={OUTCOME[group.outcome][1]}>{OUTCOME[group.outcome][0]}</Pill>
              <span className="font-medium">{group.app}</span>
              <span className="truncate text-muted">{reasonLabel(group.reason)}</span>
            </Row>
          ))}
          {data.missing.includes("requests") && <li className="px-5 py-2.5 text-[13px] text-faint">Failures not reported by the brain yet</li>}
          {data.capped.map((person) => (
            <Row key={person.id} aside={`${dollars(person.cents)} of ${dollars(person.cap)}`} onClick={() => go("people", { id: person.id })}>
              <Pill tone="violet">Cap</Pill><span className="font-medium">{person.name}</span><span className="text-muted">at beta cap (whole-day spend)</span>
            </Row>
          ))}
          {data.relinks.map((move) => (
            <Row key={move.to} aside={ago(move.at)} onClick={() => go("people", { id: move.home })}>
              <Pill tone="red">Moved</Pill><span className="font-medium">{move.name}</span>
              <span className="truncate text-muted">signed in on a new device <span className="font-mono">{move.to}</span></span>
            </Row>
          ))}
          {data.newCrashes > 0 && (
            <Row onClick={() => go("inbox")}><Pill tone="red">Crash</Pill><span className="font-medium">{data.newCrashes} new crash report{data.newCrashes === 1 ? "" : "s"}</span></Row>
          )}
          {data.unreadFeedback > 0 && (
            <Row onClick={() => go("inbox")}><Pill tone="blue">Feedback</Pill><span className="font-medium">{data.unreadFeedback} unread</span></Row>
          )}
        </ul>
      )}
    </Card>
  );
}

/** Who has Remy working right now, and where. Rechecked every 15 seconds. */
export function LiveNow() {
  const { data, error, reload } = useResource<{ runs: LiveRun[] | null }>("/api/live");
  useEffect(() => {
    const timer = setInterval(reload, 15_000);
    return () => clearInterval(timer);
  }, [reload]);
  return (
    <Card title="Live now" aside={data?.runs?.length ? `${data.runs.length} running` : undefined}>
      {!data ? <div className="p-5"><Loading error={error} retry={reload} /></div> : data.runs === null ? <Empty>Not reported by the brain yet</Empty> : !data.runs.length ? <Empty>Nobody right now</Empty> : (
        <ul className="mt-2 mb-2">
          {data.runs.map((run) => (
            <Row key={run.id} aside={ago(run.startedAt)} onClick={() => go("people", { id: run.home })}>
              <span className="relative flex size-2 shrink-0">
                <span className="absolute inset-0 animate-ping rounded-full bg-good/50 motion-reduce:hidden" style={{ animationDuration: "2s" }} />
                <span className="relative size-2 rounded-full bg-good" />
              </span>
              <span className="whitespace-nowrap font-medium">{run.person}</span>
              <span className="truncate text-muted">{run.app}</span>
            </Row>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Trend({ group }: { group: FailureGroup }) {
  if (!group.prior) return <span className="text-faint">new</span>;
  const change = (group.total - group.prior) / group.prior;
  if (Math.abs(change) < 0.1) return <span className="text-muted">flat</span>;
  const Arrow = change > 0 ? ArrowUpRight : ArrowDownRight;
  return <span className={clsx("inline-flex items-center gap-0.5", change > 0 ? "text-bad" : "text-good")}><Arrow size={12} weight="bold" />{Math.round(Math.abs(change) * 100)}%</span>;
}

/** Where to aim fixes: failed and stopped requests by app and reason over 7 days, against the week before. */
export function FailuresByApp({ className }: { className?: string }) {
  const { data, error, reload } = useResource<{ groups: FailureGroup[] | null }>("/api/failures");
  return (
    <Card title="Failures by app and reason" aside="7 days, vs week before" className={className}>
      {!data ? <div className="p-5"><Loading error={error} retry={reload} /></div> : data.groups === null ? <Empty>Not reported by the brain yet</Empty> : !data.groups.length ? <Empty>No failures this week</Empty> : (
        <ul className="mt-2 mb-2">
          {data.groups.slice(0, 8).map((group) => (
            <Row key={group.app + group.reason} onClick={() => go("requests", { app: group.app, reason: group.reason, outcome: "problems" })}
              aside={<span className="flex items-center gap-4"><span className="w-8 text-right font-medium text-fg">{group.total}</span><span className="w-12 text-right"><Trend group={group} /></span></span>}>
              <span className="w-20 shrink-0 font-medium">{group.app}</span>
              <span className="w-40 truncate text-muted">{reasonLabel(group.reason)}</span>
              <span className="ml-auto h-6 w-28 shrink-0" aria-hidden>
                <ResponsiveContainer>
                  <BarChart data={group.days.map((n, i) => ({ i, n }))} barCategoryGap="18%">
                    <Bar dataKey="n" fill="var(--color-bad)" fillOpacity={0.75} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </span>
            </Row>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Invited to installed to set up to first request, then who came back on day 2 and day 7. */
export function FunnelCard() {
  const { data, error, reload } = useResource<{ funnel: Funnel | null }>("/api/funnel");
  return (
    <Card title="Funnel and retention">
      {!data ? <div className="p-5"><Loading error={error} retry={reload} /></div> : data.funnel === null ? <Empty>Not reported by the brain yet</Empty> : (
        <ol className="grid gap-3 px-5 pt-4 pb-5">
          {data.funnel.stages.map((stage, n) => (
            <li key={stage.key} className="grid gap-1.5 text-[13px]">
              <div className="flex justify-between gap-3">
                <span className={clsx(n > 3 && "text-muted")}>{stage.label}</span>
                <span className="text-muted"><span className="font-medium text-fg">{stage.count}</span> of {stage.of}{stage.of ? ` · ${Math.round((stage.count / stage.of) * 100)}%` : ""}</span>
              </div>
              <Meter value={stage.count} max={Math.max(stage.of, 1)} tone={n > 3 ? "violet" : "blue"} />
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

export function SystemStrip() {
  const { data } = useResource<System>("/api/system");
  if (!data) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[18px] border border-line bg-raised px-5 py-3 text-[12px] text-muted">
      <span>Brain <span className="font-mono text-fg">{data.brain ?? "—"}</span></span>
      <span>Keys <span className="font-mono text-fg">{data.keys ?? "—"}</span></span>
      <span className="flex min-w-56 flex-1 items-center gap-3">
        <span className="shrink-0">Pool today <span className="text-fg">{data.poolCents === null ? "—" : dollars(data.poolCents)}</span>{data.poolCap !== null && ` of ${dollars(data.poolCap, 0)}`}</span>
        {data.poolCents !== null && data.poolCap !== null && <Meter value={data.poolCents} max={data.poolCap} className="flex-1" />}
      </span>
    </div>
  );
}
