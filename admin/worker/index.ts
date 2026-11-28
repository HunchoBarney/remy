import { handle } from "./app.ts";
import { AdminStore } from "./admin-store.ts";
import { brainSource } from "./brain.ts";
import { demoSource } from "./demo.ts";
import { accessIdentity } from "./security.ts";

export { AdminStore };

interface Env {
  ASSETS: Fetcher;
  STORE: DurableObjectNamespace<AdminStore>;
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
    const store = env.STORE.get(env.STORE.idFromName("admin"));
    return handle(request, {
      identify: demo ? async () => ({ email: "owner@preview", session: "preview" }) : accessIdentity({ team: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, owner: env.OWNER_EMAIL }),
      csrfSecret: demo ? DEMO_SECRET : env.CSRF_SECRET!,
      source: demo ? demoSource() : brainSource(env.BRAIN!, env.ADMIN_TOKEN!),
      store: {
        record: async (entry) => store.record(entry),
        list: async (limit) => store.list(limit),
        passkeys: async () => store.passkeys(),
        addPasskey: async (passkey) => store.addPasskey(passkey),
        setCounter: async (id, counter) => store.setCounter(id, counter),
        putChallenge: async (session, challenge, kind, expires) => store.putChallenge(session, challenge, kind, expires),
        takeChallenge: async (session, now) => store.takeChallenge(session, now),
        grant: async (session, until) => store.grant(session, until),
        granted: async (session, now) => store.granted(session, now),
      },
      assets: (req) => env.ASSETS.fetch(req),
      demo,
    });
  },
} satisfies ExportedHandler<Env>;
