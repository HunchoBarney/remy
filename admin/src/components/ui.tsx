import NumberFlow from "@number-flow/react";
import { clsx } from "clsx";
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";
import { describe } from "../lib/api.ts";

export function Card({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx("rounded-[18px] border border-line bg-raised", className)}>
      {title !== undefined && (
        <header className="flex items-baseline justify-between gap-4 px-5 pt-4">
          <h2 className="text-[13px] font-semibold tracking-[-0.005em]">{title}</h2>
          {aside && <div className="text-[12px] text-muted">{aside}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/** A headline number. Null is a metric the brain doesn't report yet: a dash. */
export function Stat({ label, value, format, suffix, sub, children }: {
  label: string; value: number | null; format?: ComponentProps<typeof NumberFlow>["format"]; suffix?: string; sub?: ReactNode; children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-[18px] border border-line bg-raised px-5 py-4">
      <span className="text-[12px] font-medium text-muted">{label}</span>
      <span className="text-[28px] font-semibold leading-8 tracking-[-0.025em]">
        {value === null ? <span className="text-faint" title="Not reported by the brain yet">—</span> : <NumberFlow value={value} format={format} suffix={suffix} />}
      </span>
      {sub && <span className="truncate text-[12px] text-muted">{sub}</span>}
      {children}
    </div>
  );
}

/** How much of a cap is used: blue, then red past 80%. */
export function Meter({ value, max, className, tone = "cap" }: { value: number; max: number; className?: string; tone?: "cap" | "blue" | "violet" }) {
  const share = max > 0 ? Math.min(value / max, 1) : 0;
  return (
    <div className={clsx("h-1 overflow-hidden rounded-full bg-sunk", className)} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <div className={clsx("h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-quint)]", tone === "violet" ? "bg-spend" : tone === "blue" || share < 0.8 ? "bg-ok" : "bg-bad")} style={{ width: `${share * 100}%` }} />
    </div>
  );
}

const TONES = {
  neutral: "bg-sunk text-muted",
  blue: "bg-ok/12 text-ok",
  green: "bg-good/12 text-good",
  red: "bg-bad/12 text-bad",
  violet: "bg-spend/12 text-spend",
} as const;

export function Pill({ tone = "neutral", children }: { tone?: keyof typeof TONES; children: ReactNode }) {
  return <span className={clsx("inline-flex h-5 items-center rounded-full px-2 text-[11px] font-medium whitespace-nowrap", TONES[tone])}>{children}</span>;
}

type Variant = "primary" | "quiet" | "danger";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-fg text-bg hover:opacity-90",
  quiet: "bg-sunk text-fg hover:bg-line",
  danger: "bg-bad text-white hover:opacity-90",
};

export function Button({ variant = "quiet", className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      type="button"
      {...props}
      className={clsx(
        "inline-flex h-8 select-none items-center justify-center gap-1.5 rounded-[10px] px-3 text-[13px] font-medium transition-[transform,opacity,background-color] duration-150 ease-out active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40",
        VARIANTS[variant], className,
      )}
    />
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-5 py-10 text-center text-[13px] text-faint">{children}</div>;
}

export function Loading({ error, retry }: { error?: unknown; retry?: () => void }) {
  if (error) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-3 rounded-[18px] bg-sunk text-[13px] text-muted" role="alert">
        {describe(error)}
        {retry && <Button onClick={retry}>Try again</Button>}
      </div>
    );
  }
  return <div className="h-40 animate-pulse rounded-[18px] bg-sunk motion-reduce:animate-none" aria-label="Loading" />;
}

export function Dot({ live }: { live: boolean }) {
  return <span className={clsx("inline-block size-1.5 shrink-0 rounded-full", live ? "bg-good" : "bg-stop")} aria-label={live ? "Online" : "Offline"} />;
}
