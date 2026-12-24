// Magic UI · Marquee · MIT License · Copyright (c) Magic UI
// https://github.com/magicuidesign/magicui/blob/main/apps/www/registry/magicui/marquee.tsx
// Changed for Remy: only the first copy is read out (the rest are
// aria-hidden), and it can name itself as a list.

import type { ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

interface MarqueeProps extends ComponentPropsWithoutRef<"div"> {
  reverse?: boolean;
  pauseOnHover?: boolean;
  vertical?: boolean;
  repeat?: number;
  /** Names the first copy as a list; its children should be listitems. */
  label?: string;
}

export function Marquee({
  className,
  reverse = false,
  pauseOnHover = false,
  children,
  vertical = false,
  repeat = 4,
  label,
  ...props
}: MarqueeProps) {
  return (
    <div
      {...props}
      className={cn(
        "group flex gap-(--gap) overflow-hidden p-2 [--duration:40s] [--gap:1rem]",
        vertical ? "flex-col" : "flex-row",
        className,
      )}
    >
      {Array.from({ length: repeat }, (_, i) => (
        <div
          key={i}
          role={i === 0 && label ? "list" : undefined}
          aria-label={i === 0 ? label : undefined}
          aria-hidden={i > 0 || undefined}
          className={cn(
            "marquee-copy flex shrink-0 justify-around gap-(--gap)",
            {
              "animate-marquee flex-row": !vertical,
              "animate-marquee-vertical flex-col": vertical,
              "group-hover:[animation-play-state:paused]": pauseOnHover,
              "[animation-direction:reverse]": reverse,
            },
          )}
        >
          {children}
        </div>
      ))}
    </div>
  );
}
