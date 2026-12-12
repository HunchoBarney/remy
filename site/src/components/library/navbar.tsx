// knot-ui · Navbar · https://knot-ui.trupal.me/r/navbar.json (shadcn registry;
// no licence published). Installed with the shadcn CLI. Changed for Remy: a
// plain <a> in place of next/link, the panel in Remy's glass colours, and
// optional page links that fade out while the bar is collapsed, and no width
// animation on first paint.
"use client";

import { motion } from "motion/react";
import { useEffect, useState } from "react";

/** A single navigation link entry. */
export interface NavItem {
  label: string;
  href: string;
  /** React node rendered before the label (icon, SVG, Image, etc.). */
  icon?: React.ReactNode;
}

export interface NavbarProps {
  /**
   * Brand / logo item on the left.
   * @default { label: "Knot-ui", href: "/" }
   */
  logo?: NavItem;
  /** Page links in the middle, shown while the bar is expanded on wide screens. */
  links?: NavItem[];
  /**
   * Label for the login / CTA link on the right.
   * @default "Login"
   */
  loginLabel?: string;
  /**
   * href for the login / CTA link.
   * @default "/login"
   */
  loginHref?: string;
  /**
   * Width when at the top of the page (fully expanded).
   * @default "min(56rem, calc(100vw - 2rem))"
   */
  expandedWidth?: string;
  /**
   * Width after scrolling past `shrinkAfter`. Corners also animate to a full
   * pill shape at this point.
   * @default "min(18rem, calc(100vw - 2rem))"
   */
  collapsedWidth?: string;
  /**
   * Scroll distance in pixels before the navbar fully collapses.
   * @default 200
   */
  shrinkAfter?: number;
  className?: string;
}

export const Navbar = ({
  logo = {
    label: "Knot-ui",
    href: "/",
    icon: <img src="/home.svg" width={25} height={25} alt="" />,
  },
  links = [],
  loginLabel = "Login",
  loginHref = "/login",
  expandedWidth = "min(56rem, calc(100vw - 2rem))",
  collapsedWidth = "min(18rem, calc(100vw - 2rem))",
  shrinkAfter = 200,
  className = "",
}: NavbarProps) => {
  const [isCollapsed, setIsCollapsed] = useState(false);

  useEffect(() => {
    const onScroll = () => setIsCollapsed(window.scrollY >= shrinkAfter);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [shrinkAfter]);

  return (
    <div
      className={`fixed top-0 left-1/2 -translate-x-1/2 mt-5 z-50 ${className}`}
    >
      <motion.nav
        initial={false}
        animate={{
          width: isCollapsed ? collapsedWidth : expandedWidth,
        }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        aria-label="Site navigation"
        className="relative bg-white/75 backdrop-blur-xl ring-1 ring-black/5 pl-5 pr-2 rounded-xl py-1 flex justify-between items-center shadow-sm overflow-hidden"
      >
        {/* Logo / brand */}
        <a
          href={logo.href}
          className="inline-flex items-center gap-2 px-3 py-2 whitespace-nowrap"
        >
          {logo.icon && <span className="shrink-0">{logo.icon}</span>}
          <span className="text-base font-semibold text-neutral-900 tracking-tight">
            {logo.label}
          </span>
        </a>

        {links.length > 0 && (
          <ul
            className={`absolute left-1/2 -translate-x-1/2 hidden md:flex items-center gap-1 transition-opacity duration-150 ${isCollapsed ? "opacity-0 invisible" : "opacity-100"}`}
          >
            {links.map((l) => (
              <li key={l.href}>
                <a
                  href={l.href}
                  className="inline-flex items-center px-3 py-2 text-sm font-medium text-neutral-500 hover:text-neutral-950 transition-colors whitespace-nowrap"
                >
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
        )}

        {/* Login / CTA */}
        <a
          href={loginHref}
          className="nav-cta inline-flex items-center my-1 px-3.5 h-8 rounded-full text-sm font-medium whitespace-nowrap"
        >
          {loginLabel}
        </a>
      </motion.nav>
    </div>
  );
};

Navbar.displayName = "Navbar";
