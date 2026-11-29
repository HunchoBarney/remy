import type { ReservationDay } from "../shared/types.ts";

const COLUMNS = ["email", "created_at", "pay_intent", "devices", "fair_price", "utm", "reserved_at", "plan"] as const;
type ReservationRow = Record<(typeof COLUMNS)[number], string | number | null>;

function csvCell(value: ReservationRow[keyof ReservationRow]) {
  const text = String(value ?? "");
  const prefix = /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u.test(text) ? "'" : "";
  return `"${prefix}${text.replaceAll('"', '""')}"`;
}

export async function reservationCsv(db: D1Database): Promise<Response> {
  const columns = COLUMNS.join(",");
  const { results } = await db.prepare(`SELECT ${COLUMNS.join(", ")} FROM launch_waitlist ORDER BY created_at, email`).all<ReservationRow>();
  const lines = [columns, ...results.map((row) => COLUMNS.map((column) => csvCell(row[column])).join(","))];
  return new Response(lines.join("\r\n") + "\r\n", { headers: {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": 'attachment; filename="launch-reservations.csv"',
    "cross-origin-resource-policy": "same-origin",
  } });
}

export async function reservationSummary(db: D1Database): Promise<ReservationDay[]> {
  const { results } = await db.prepare(`
    WITH recent AS (
      SELECT date(created_at) AS day, pay_intent, fair_price, reserved_at, plan
      FROM launch_waitlist
      WHERE date(created_at) BETWEEN date('now', '-29 days') AND date('now')
    ),
    prices AS (
      SELECT day, fair_price,
        row_number() OVER (PARTITION BY day ORDER BY fair_price) AS rank,
        count(*) OVER (PARTITION BY day) AS total
      FROM recent WHERE fair_price IS NOT NULL
    ),
    medians AS (
      SELECT day, avg(fair_price) AS median
      FROM prices
      WHERE rank IN ((total + 1) / 2, (total + 2) / 2)
      GROUP BY day
    )
    SELECT recent.day, count(*) AS signups,
      count(*) FILTER (WHERE pay_intent = 'yes') AS yes,
      count(*) FILTER (WHERE pay_intent = 'maybe') AS maybe,
      count(*) FILTER (WHERE pay_intent = 'no') AS no,
      max(medians.median) AS medianFairPrice,
      count(reserved_at) AS reserved,
      count(*) FILTER (WHERE plan = 'remy') AS remy,
      count(*) FILTER (WHERE plan = 'pro') AS pro,
      count(*) FILTER (WHERE plan = 'max') AS max
    FROM recent LEFT JOIN medians USING (day)
    GROUP BY recent.day
    ORDER BY recent.day DESC
  `).all<Omit<ReservationDay, "plans"> & ReservationDay["plans"]>();
  return results.map(({ remy, pro, max, ...day }) => ({ ...day, plans: { remy, pro, max } }));
}
