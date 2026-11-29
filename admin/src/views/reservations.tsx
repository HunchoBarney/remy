import { useState } from "react";
import { toast } from "sonner";
import type { ReservationDay } from "../../shared/types.ts";
import { Button, Card, Empty, Loading } from "../components/ui.tsx";
import { describe, downloadReservations, useResource } from "../lib/api.ts";
import { shortDay } from "../lib/format.ts";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const price = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function ReservationsCard({ className }: { className?: string }) {
  const { data, error, reload } = useResource<{ days: ReservationDay[] }>("/api/reservations/summary");
  const [downloading, setDownloading] = useState(false);
  const download = async () => {
    setDownloading(true);
    try {
      await downloadReservations();
    } catch (error) {
      toast.error(describe(error));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Card
      title="Launch reservations"
      className={className}
      aside={<Button disabled={downloading} onClick={download}>{downloading ? "Downloading…" : "Download CSV"}</Button>}
    >
      <p className="px-5 pt-2 text-[12px] text-muted">Daily · Last 30 days (UTC)</p>
      {!data ? <div className="p-5"><Loading error={error} retry={reload} /></div> : !data.days.length ? <Empty>No launch signups in the last 30 days</Empty> : (
        <div className="mt-3 overflow-x-auto" tabIndex={0} role="region" aria-label="Reservation metrics">
          <table className="w-full min-w-[680px] text-left text-[13px] tabular-nums" aria-label="Daily launch reservations">
            <thead className="text-[12px] text-muted">
              <tr className="whitespace-nowrap [&>th]:px-3 [&>th]:pb-2 [&>th]:font-medium">
                <th scope="col" className="!pl-5">Day</th>
                <th scope="col">Signups</th>
                <th scope="col">Yes</th>
                <th scope="col">Maybe</th>
                <th scope="col">No</th>
                <th scope="col">Median fair price</th>
                <th scope="col">Reserved</th>
                <th scope="col" className="!pr-5">Plans</th>
              </tr>
            </thead>
            <tbody>
              {data.days.map((day) => (
                <tr key={day.day} className="whitespace-nowrap border-t border-line [&>td]:px-3 [&>td]:py-2.5">
                  <th scope="row" className="py-2.5 pr-3 pl-5 font-medium">{shortDay(day.day)}</th>
                  <td>{day.signups.toLocaleString()}</td>
                  <td>{percent.format(day.yes / day.signups)}</td>
                  <td>{percent.format(day.maybe / day.signups)}</td>
                  <td>{percent.format(day.no / day.signups)}</td>
                  <td>{day.medianFairPrice === null ? "—" : price.format(day.medianFairPrice)}</td>
                  <td>{percent.format(day.reserved / day.signups)}</td>
                  <td className="!pr-5 text-muted">Remy: {day.plans.remy.toLocaleString()} · Pro: {day.plans.pro.toLocaleString()} · Max: {day.plans.max.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
