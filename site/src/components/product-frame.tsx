import type { ReactNode } from "react";

/**
 * A rounded "screen" around a real product render, lit from behind by a
 * still Siri glow. The glow never moves: the motion on the page belongs to
 * the product clips.
 */
export function ProductFrame({
  children,
  glow = true,
  className = "",
}: {
  children: ReactNode;
  glow?: boolean;
  className?: string;
}) {
  return (
    <div className="relative isolate">
      {glow && <div className="siri-glow" aria-hidden="true" />}
      <div
        className={`relative overflow-hidden rounded-[20px] border border-border bg-island md:rounded-[28px] ${className}`}
      >
        {children}
      </div>
    </div>
  );
}
