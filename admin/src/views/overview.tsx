import { Bar, BarChart, CartesianGrid, Line, ComposedChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, Area } from "recharts";
import type { Overview, Person } from "../../shared/types.ts";
import { Card, Loading, Meter, Stat } from "../components/ui.tsx";
import { useResource } from "../lib/api.ts";
import { dollars, shortDay } from "../lib/format.ts";
import { FailuresByApp, FunnelCard, LiveNow, NeedsAttention, SystemStrip } from "./today.tsx";

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const axis = { fontSize: 11, fill: "var(--color-faint)" };

function Tip({ active, payload, label, rows }: { active?: boolean; payload?: { dataKey: string; value: number }[]; label?: string; rows: [string, string, (value: number) => string][] }) {
  if (!active || !payload?.length || !label) return null;
  return (
    <div className="min-w-36 rounded-[12px] border border-line bg-raised px-3 py-2 text-[12px] shadow-[0_8px_30px_-12px_rgba(0,0,0,0.3)]">
      <div className="mb-1 font-semibold">{shortDay(label)}</div>
      {rows.map(([key, name, show]) => {
        const value = payload.find((row) => row.dataKey === key)?.value;
        return value === undefined ? null : (
          <div key={key} className="flex items-center justify-between gap-4 text-muted">
            <span>{name}</span>
            <span className="font-medium text-fg">{show(value)}</span>
          </div>
        );
      })}
    </div>
  );
}

export function OverviewView() {
  const { data, error, reload } = useResource<Overview>("/api/overview");
  const { data: people } = useResource<{ people: Person[] }>("/api/people");
  if (!data) return error ? <Loading error={error} retry={reload} /> : <div className="grid gap-3"><Loading /><Loading /></div>;
  const today = data.days.at(-1)!;
  const week = data.days.slice(-7);
  const sum = (rows: typeof week, pick: (row: (typeof week)[number]) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const requests = (row: (typeof week)[number]) => row.ok + row.failed + row.stopped;
  const weekTotal = sum(week, requests);
  const reported = !data.missing.includes("requests");
  const testers = (people?.people ?? []).filter((person) => !person.owner && !person.revoked).sort((a, b) => b.centsToday - a.centsToday);
  const appMax = Math.max(1, ...(data.topApps ?? []).map((row) => row.requests));

  return (
    <div className="grid gap-3">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Active testers" value={data.activeToday} sub={data.activeWeek === null ? undefined : `${data.activeWeek} this week`} />
        <Stat label="Requests today" value={reported ? requests(today) : null} sub={reported ? `${weekTotal.toLocaleString()} this week` : undefined} />
        <Stat
          label="Succeeded, 7 days"
          value={reported && weekTotal ? sum(week, (row) => row.ok) / weekTotal : null}
          format={{ style: "percent", maximumFractionDigits: 1 }}
          sub={reported ? `${sum(week, (row) => row.failed)} failed · ${sum(week, (row) => row.stopped)} stopped` : undefined}
        />
        <Stat label="Average latency" value={data.latencyMs ? data.latencyMs.avg / 1000 : null} format={{ maximumFractionDigits: 1 }} suffix=" s"
          sub={data.latencyMs ? `p95 ${(data.latencyMs.p95 / 1000).toFixed(1)} s` : undefined} />
        <Stat label="Tester spend today" value={today.testerCents / 100} format={{ style: "currency", currency: "USD" }} sub={`of ${dollars(data.caps.all, 0)} cap · you ${dollars(today.ownerCents)}`}>
          <Meter value={today.testerCents} max={data.caps.all} className="mt-1" />
        </Stat>
        <Stat label="Feedback this week" value={sum(week, (row) => row.feedback)} sub={`${sum(week, (row) => row.crashes)} crash reports`} />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <NeedsAttention className="lg:col-span-2" />
        <LiveNow />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <FailuresByApp className="lg:col-span-2" />
        <FunnelCard />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <Card title="Requests" aside={<Legend items={[["Done", "var(--color-ok)"], ["Failed", "var(--color-bad)"], ["Stopped", "var(--color-stop)"]]} />} className="lg:col-span-2">
          <div className="h-64 px-2 pt-3 pb-2">
            {reported ? (
              <ResponsiveContainer>
                <BarChart data={data.days} barCategoryGap="28%">
                  <CartesianGrid vertical={false} stroke="var(--color-line)" />
                  <XAxis dataKey="day" tickFormatter={shortDay} tick={axis} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
                  <YAxis tick={axis} axisLine={false} tickLine={false} width={32} allowDecimals={false} />
                  <Tooltip cursor={{ fill: "var(--color-sunk)" }} content={<Tip rows={[["ok", "Done", String], ["failed", "Failed", String], ["stopped", "Stopped", String]]} />} />
                  <Bar dataKey="ok" stackId="r" fill="var(--color-ok)" isAnimationActive={!reduced} />
                  <Bar dataKey="failed" stackId="r" fill="var(--color-bad)" isAnimationActive={!reduced} />
                  <Bar dataKey="stopped" stackId="r" fill="var(--color-stop)" radius={[4, 4, 0, 0]} isAnimationActive={!reduced} />
                </BarChart>
              </ResponsiveContainer>
            ) : <Unreported />}
          </div>
        </Card>
        <Card title="Top apps" aside="7 days">
          <ol className="grid gap-2.5 px-5 pt-4 pb-5">
            {data.topApps ? data.topApps.slice(0, 8).map((row) => (
              <li key={row.app} className="grid grid-cols-[88px_1fr_40px] items-center gap-3 text-[13px]">
                <span className="truncate">{row.app}</span>
                <span className="h-1.5 rounded-full bg-sunk"><span className="block h-full rounded-full bg-ok/80" style={{ width: `${(row.requests / appMax) * 100}%` }} /></span>
                <span className="text-right text-muted">{row.requests}</span>
              </li>
            )) : <Unreported />}
          </ol>
        </Card>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <Card title={<>Spend per day <span className="font-normal text-muted">· tester cap {dollars(data.caps.all, 0)}/day</span></>} aside={<Legend items={[["Testers", "var(--color-spend)"], ["You", "var(--color-faint)"]]} />} className="lg:col-span-2">
          <div className="h-64 px-2 pt-3 pb-2">
            {data.missing.includes("past spend") ? <Unreported /> : (
              <ResponsiveContainer>
                <ComposedChart data={data.days}>
                  <defs>
                    <linearGradient id="spend" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--color-spend)" stopOpacity={0.25} />
                      <stop offset="100%" stopColor="var(--color-spend)" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} stroke="var(--color-line)" />
                  <XAxis dataKey="day" tickFormatter={shortDay} tick={axis} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
                  <YAxis tick={axis} axisLine={false} tickLine={false} width={40} tickFormatter={(cents: number) => dollars(cents, 0)} domain={[0, (max: number) => Math.max(max * 1.25, 100)]} />
                  <Tooltip cursor={{ stroke: "var(--color-line)" }} content={<Tip rows={[["testerCents", "Testers", (v) => dollars(v)], ["ownerCents", "You", (v) => dollars(v)]]} />} />
                  <ReferenceLine y={data.caps.all} stroke="var(--color-bad)" strokeDasharray="4 4" strokeOpacity={0.6} ifOverflow="hidden" />
                  <Area dataKey="testerCents" type="monotone" stroke="var(--color-spend)" strokeWidth={2} fill="url(#spend)" isAnimationActive={!reduced} />
                  <Line dataKey="ownerCents" type="monotone" stroke="var(--color-faint)" strokeWidth={1.5} dot={false} isAnimationActive={!reduced} />
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>
        <Card title="Spend today by tester" aside={`cap ${dollars(data.caps.home, 0)} each`}>
          <ul className="grid gap-3 px-5 pt-4 pb-5">
            {testers.length ? testers.slice(0, 7).map((person) => (
              <li key={person.id} className="grid gap-1.5 text-[13px]">
                <div className="flex justify-between gap-3"><span className="truncate">{person.name}</span><span className="text-muted">{dollars(person.centsToday)}</span></div>
                <Meter value={person.centsToday} max={data.caps.home} />
              </li>
            )) : <li className="text-[13px] text-faint">No testers yet</li>}
          </ul>
        </Card>
      </div>
      <SystemStrip />
    </div>
  );
}

function Legend({ items }: { items: [string, string][] }) {
  return (
    <span className="flex gap-3">
      {items.map(([name, color]) => (
        <span key={name} className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: color }} />{name}</span>
      ))}
    </span>
  );
}

function Unreported() {
  return <div className="flex h-full min-h-24 items-center justify-center text-[13px] text-faint">Not reported by the brain yet</div>;
}
