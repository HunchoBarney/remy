import { handle } from "./app.ts";
import { AdminStore } from "./admin-store.ts";
import { brainSource } from "./brain.ts";
import { demoSource } from "./demo.ts";
import { accessIdentity } from "./security.ts";

export { AdminStore };

interface Env {
  ASSETS: Fetcher;
  STORE: DurableObjectNamespace<AdminStore>;
  /** remy-brain's BrainAdmin entrypoint, the only way to its /admin routes; absent in the preview. */
  BRAIN?: Fetcher;
  RESERVATIONS_DB?: D1Database;
  CSRF_SECRET?: string;
  /** The Zero Trust team domain, such as remy.cloudflareaccess.com. */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's audience tag. */
  ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
  /** A one-time secret that lets a passkey be registered; delete it once Touch ID is set up. */
  PASSKEY_ENROLL?: string;
  /** "1" only in the preview: fake data and no sign-in. Refused with live data bindings. */
  DEMO?: string;
}

const DEMO_SECRET = "remy-admin-preview";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const demo = env.DEMO === "1";
    if (demo && env.BRAIN) return new Response("Misconfigured: the preview must not reach the brain\n", { status: 500 });
    if (demo && env.RESERVATIONS_DB) return new Response("Misconfigured: the preview must not reach reservations\n", { status: 500 });
    if (!demo && (!env.BRAIN || !env.CSRF_SECRET)) return new Response("Misconfigured\n", { status: 500 });
    const store = env.STORE.get(env.STORE.idFromName("admin"));
    return handle(request, {
      identify: demo ? async () => ({ email: "owner@preview", session: "preview" }) : accessIdentity({ team: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, owner: env.OWNER_EMAIL }),
      csrfSecret: demo ? DEMO_SECRET : env.CSRF_SECRET!,
      source: demo ? demoSource() : brainSource(env.BRAIN!),
      store: {
        record: async (entry) => store.record(entry),
        list: async (limit) => store.list(limit),
        passkeys: async () => store.passkeys(),
        addPasskey: async (passkey) => store.addPasskey(passkey),
        replacePasskeys: async (passkey) => store.replacePasskeys(passkey),
        enrollUsed: async (hash) => store.enrollUsed(hash),
        claimEnroll: async (hash) => store.claimEnroll(hash),
        setCounter: async (id, counter) => store.setCounter(id, counter),
        putChallenge: async (session, pending, expires) => store.putChallenge(session, pending, expires),
        takeChallenge: async (session, now) => store.takeChallenge(session, now),
        marked: async (kind) => new Set(await store.marked(kind)),
        mark: async (kind, ids) => store.mark(kind, ids),
        grant: async (session, action, target, body, until) => store.grant(session, action, target, body, until),
        consumeGrant: async (session, action, target, body, now) => store.consumeGrant(session, action, target, body, now),
      },
      assets: (req) => env.ASSETS.fetch(req),
      demo,
      ...(!demo && env.RESERVATIONS_DB ? { reservationsDb: env.RESERVATIONS_DB } : {}),
      ...(env.PASSKEY_ENROLL ? { enroll: env.PASSKEY_ENROLL } : {}),
    });
  },
} satisfies ExportedHandler<Env>;
