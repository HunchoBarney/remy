import { createFileRoute, Outlet } from "@tanstack/react-router";
import { DitherBand } from "@/components/dither-band";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { MotionPauseProvider } from "@/components/remy/motion-pause";

export const Route = createFileRoute("/_site")({
  component: SiteLayout,
});

function SiteLayout() {
  return (
    <MotionPauseProvider>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[60] focus:rounded-full focus:bg-accent focus:px-4 focus:py-2 focus:text-accent-fg"
      >
        Skip to content
      </a>
      <DitherBand />
      <SiteHeader />
      <main id="main" className="relative flex-1 pt-20">
        <Outlet />
      </main>
      <SiteFooter />
    </MotionPauseProvider>
  );
}
