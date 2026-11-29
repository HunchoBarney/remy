import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Logo } from "@/components/logo";
import { siteConfig } from "@/site.config";

export function SiteHeader() {
  const [open, setOpen] = useState(false);

  return (
    <header
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
      className="sticky top-0 z-50 border-b border-border/70 bg-bg/80 backdrop-blur-xl backdrop-saturate-150"
    >
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-8 px-5 md:px-6">
        <Link
          to="/"
          className="flex items-center gap-2 text-[17px] font-semibold tracking-tight"
          aria-label={`${siteConfig.name} home`}
        >
          <Logo />
          {siteConfig.name}
        </Link>

        <nav aria-label="Main" className="gap-7 max-md:hidden md:flex">
          {siteConfig.nav.map((item) => (
            <Link
              key={item.href}
              to={item.href}
              className="text-sm text-fg-muted transition-colors hover:text-fg"
              activeProps={{ className: "text-fg", "aria-current": "page" }}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-3">
          <Link
            to="/download"
            hash="invite"
            className="pressable rounded-full bg-accent px-4 py-1.5 text-sm font-medium text-accent-fg hover:opacity-85"
          >
            Request a beta invite
          </Link>
          <button
            type="button"
            aria-expanded={open}
            aria-controls="mobile-nav"
            onClick={() => setOpen((v) => !v)}
            className="pressable flex size-11 items-center justify-center rounded-full md:hidden"
          >
            <span className="sr-only">{open ? "Close menu" : "Open menu"}</span>
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
              {open ? (
                <path
                  d="M4 4l10 10M14 4L4 14"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              ) : (
                <path
                  d="M2.5 6h13M2.5 12h13"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              )}
            </svg>
          </button>
        </div>
      </div>

      <nav
        id="mobile-nav"
        aria-label="Mobile"
        hidden={!open}
        className="border-t border-border px-5 pb-4 md:hidden"
      >
        <ul className="flex flex-col">
          {siteConfig.nav.map((item) => (
            <li key={item.href}>
              <Link
                to={item.href}
                onClick={() => setOpen(false)}
                className="block py-3 text-base text-fg"
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}
