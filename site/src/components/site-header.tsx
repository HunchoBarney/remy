import { Navbar } from "@/components/library/navbar";
import { Logo } from "@/components/logo";
import { siteConfig } from "@/site.config";

/** The one header on every page: the owner's knot-ui navbar with the site's
 * links and its one call to action. */
export function SiteHeader() {
  return (
    <Navbar
      className="site-header"
      logo={{ label: siteConfig.name, href: "/", icon: <Logo size={24} /> }}
      links={[...siteConfig.nav]}
      loginLabel={siteConfig.cta.label}
      loginHref={siteConfig.cta.href}
      expandedWidth="min(64rem, calc(100vw - 2rem))"
      collapsedWidth="min(22rem, calc(100vw - 2rem))"
      shrinkAfter={160}
    />
  );
}
