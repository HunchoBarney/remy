import { BorderBeam } from "border-beam";
import { type ReactNode, useState } from "react";

/**
 * Libraries.dev's Border Beam around a panel, lit only while something inside
 * it has focus: the same idea as Remy ringing the control it is using. The
 * beam animates custom properties on the main thread, so it never runs while
 * the page is idle, and Border Beam holds it still under Reduce Motion.
 */
export function FocusBeam({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  const [lit, setLit] = useState(false);
  return (
    <div
      className="relative isolate"
      onFocus={() => setLit(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null))
          setLit(false);
      }}
    >
      <div className="siri-glow" aria-hidden="true" />
      <BorderBeam
        size="md"
        colorVariant="colorful"
        theme="dark"
        strength={0.9}
        active={lit}
      >
        <div
          className={`relative overflow-hidden rounded-[28px] border border-border ${className}`}
        >
          {children}
        </div>
      </BorderBeam>
    </div>
  );
}
