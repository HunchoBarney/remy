import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { NotFound } from "@/components/not-found";
import appCss from "@/styles/app.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, viewport-fit=cover",
      },
      { name: "color-scheme", content: "light dark" },
      {
        name: "theme-color",
        content: "#fbfbfd",
        media: "(prefers-color-scheme: light)",
      },
      {
        name: "theme-color",
        content: "#000000",
        media: "(prefers-color-scheme: dark)",
      },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      ...["regular", "semibold"].map((w) => ({
        rel: "preload",
        href: `/fonts/open-runde/open-runde-${w}.woff2`,
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous" as const,
      })),
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      {
        rel: "icon",
        type: "image/png",
        sizes: "32x32",
        href: "/favicon-32.png",
      },
      {
        rel: "apple-touch-icon",
        sizes: "180x180",
        href: "/apple-touch-icon.png",
      },
      { rel: "manifest", href: "/site.webmanifest" },
    ],
    // "Use my own cursor", applied before first paint so the custom cursor
    // never flashes for someone who turned it off.
    scripts: [
      {
        children:
          "try{localStorage.getItem('remy-own-cursor')==='1'&&document.documentElement.classList.add('own-cursor')}catch(e){}",
      },
    ],
  }),
  // The <html> document is the shell, not the root component, so a 404 still
  // renders with its <head>, stylesheet and scripts.
  shellComponent: RootDocument,
  notFoundComponent: NotFound,
  component: Outlet,
});

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body className="flex min-h-svh flex-col bg-bg text-fg">
        {children}
        <Scripts />
      </body>
    </html>
  );
}
