import { handle } from "./app.ts";
import { AuditLog } from "./audit.ts";
import { brainSource } from "./brain.ts";
import { demoSource } from "./demo.ts";
import { accessIdentity } from "./security.ts";

export { AuditLog };

interface Env {
  ASSETS: Fetcher;
  AUDIT: DurableObjectNamespace<AuditLog>;
  /** remy-brain, over a service binding; absent in the preview. */
  BRAIN?: Fetcher;
  /** The brain's ADMIN_TOKEN, as this Worker's secret. */
  ADMIN_TOKEN?: string;
  CSRF_SECRET?: string;
  /** The Zero Trust team domain, such as remy.cloudflareaccess.com. */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's audience tag. */
  ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
  /** "1" only in the preview: fake data, and no sign-in. Refused next to a brain binding. */
  DEMO?: string;
}

const DEMO_SECRET = "remy-admin-preview";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const demo = env.DEMO === "1";
    if (demo && (env.BRAIN || env.ADMIN_TOKEN)) return new Response("Misconfigured: the preview must not reach the brain\n", { status: 500 });
    if (!demo && (!env.BRAIN || !env.ADMIN_TOKEN || !env.CSRF_SECRET)) return new Response("Misconfigured\n", { status: 500 });
    const audit = env.AUDIT.get(env.AUDIT.idFromName("audit"));
    return handle(request, {
      identify: demo ? async () => ({ email: "owner@preview", session: "preview" }) : accessIdentity({ team: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, owner: env.OWNER_EMAIL }),
      csrfSecret: demo ? DEMO_SECRET : env.CSRF_SECRET!,
      source: demo ? demoSource() : brainSource(env.BRAIN!, env.ADMIN_TOKEN!),
      audit: { record: async (entry) => audit.record(entry), list: async (limit) => audit.list(limit) },
      assets: (req) => env.ASSETS.fetch(req),
      demo,
    });
  },
} satisfies ExportedHandler<Env>;
