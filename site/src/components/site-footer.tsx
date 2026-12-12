import { Link } from "@tanstack/react-router";
import { CursorToggle } from "@/components/cursor-toggle";
import { Logo } from "@/components/logo";
import { siteConfig } from "@/site.config";

const linkClass = "text-sm text-fg-muted transition-colors hover:text-fg";

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-border">
      <div className="mx-auto max-w-6xl px-5 py-12 md:px-6">
        <div className="grid gap-10 sm:grid-cols-4">
          <div>
            <p className="flex items-center gap-2 font-semibold tracking-tight">
              <Logo />
              {siteConfig.name}
            </p>
            <p className="mt-3 max-w-56 text-sm text-fg-muted">
              A voice assistant for your Mac.
            </p>
          </div>
          {siteConfig.footer.map((group) => (
            <div key={group.title}>
              <p className="text-sm font-semibold">{group.title}</p>
              <ul className="mt-3 flex flex-col gap-2">
                {group.links.map((link) => (
                  <li key={link.href}>
                    <Link to={link.href} className={linkClass}>
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-12 flex flex-col gap-2 border-t border-border pt-6 text-sm text-fg-muted sm:flex-row sm:justify-between">
          {/* Prerendered in one year, hydrated in the next: the mismatch is
              expected and harmless. */}
          <p suppressHydrationWarning>
            &copy; {new Date().getFullYear()} {siteConfig.name}. For Mac.
          </p>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <CursorToggle className="inline-flex min-h-11 items-center gap-2 transition-colors hover:text-fg aria-pressed:text-fg" />
            <a
              href={`mailto:${siteConfig.supportEmail}`}
              className="transition-colors hover:text-fg"
            >
              {siteConfig.supportEmail}
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
