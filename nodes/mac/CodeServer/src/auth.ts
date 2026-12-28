import { CODEX } from "./harness/models.ts";
import { fail, type AuthState } from "./protocol.ts";
import { signInLink } from "./signInLink.ts";
import type { T3Client } from "./t3client.ts";
import { authFrom, tagOf, unchecked } from "./t3results.ts";
import { within } from "./within.ts";
import type { CodexPlan } from "./plan.ts";

const SIGN_IN_URL_WAIT_MS = 30_000;
const SIGN_IN_HOLD_MS = 10 * 60_000;
/** How long T3 may take to look at Codex for the first time. */
const AUTH_LOOK_MS = 20_000;
const SIGN_IN_IN_PROGRESS: ReadonlySet<string> = new Set(["starting", "waiting", "verifying"]);

interface SignInHold {
  phase: string;
  readonly flowId: string | null;
  /** The page to open, `null` for one that must not be, `undefined` when the flow ended without one. */
  readonly link: Promise<string | null | undefined>;
  readonly cancel: () => Promise<void>;
  readonly timer: NodeJS.Timeout;
}

interface Context {
  plan?: CodexPlan;
  call<A>(run: (client: T3Client) => Promise<A>, message: string): Promise<A>;
  log(message: string): void;
  changed(auth: AuthState, first: boolean): void;
  closing(): boolean;
  idle(): void;
}

export class Auth {
  private readonly context: Context;
  private lastAuth: AuthState | undefined;
  private authRefresh: Promise<void> | undefined;
  signIn: SignInHold | undefined;
  /** T3's last sign-in succeeded; its account may not have reached Swift yet. */
  private signedIn = false;
  private readonly signInHoldMs: number;

  constructor(context: Context, signInHoldMs = SIGN_IN_HOLD_MS) {
    this.context = context;
    this.signInHoldMs = signInHoldMs;
  }

  watch(client: T3Client) {
    return client.subscribe(
      client.rpc.subscribeServerConfig({ omitKeybindings: true }),
      (item) => {
        if (item.type === "providerStatuses" || item.type === "providerStatusDeltas") this.refreshAuth();
      },
      () => {},
    );
  }

  private async readAuth(fresh = false): Promise<AuthState> {
    const providers = await this.context.call(async (client) => {
      const known = async () => (await client.call(client.rpc["server.getConfig"]({}))).providers;
      let read = fresh ? (await client.call(client.rpc["server.refreshProviders"]({ instanceId: CODEX }))).providers : await known();
      // T3 starts Codex's side anew after a sign-out, and answers before it has looked at it.
      for (const end = Date.now() + AUTH_LOOK_MS; unchecked(read) && Date.now() < end; read = await known()) await new Promise((resolve) => setTimeout(resolve, 100));
      return read;
    }, "Could not read the sign-in state.");
    this.context.plan?.observe(providers.find((provider) => provider.instanceId === CODEX));
    return authFrom(providers);
  }

  private noteAuth(auth: AuthState) {
    if (JSON.stringify(auth) === JSON.stringify(this.lastAuth)) return;
    const first = this.lastAuth === undefined;
    this.lastAuth = auth;
    this.context.changed(auth, first);
  }

  planChanged() {
    if (this.lastAuth?.state !== "connected" || this.lastAuth.disconnectRequired || this.context.plan?.needsSignOut) return;
    const { planUnavailable, ...account } = this.lastAuth;
    const next = this.display(account);
    if (next.planUnavailable === planUnavailable) return;
    this.lastAuth = next;
    return next;
  }

  blocked() {
    const { planUnavailable: _, ...account } = this.lastAuth ?? { state: "signedOut" };
    this.noteAuth({ ...account, disconnectRequired: true });
  }

  private display(auth: AuthState): AuthState {
    if (this.context.plan?.needsSignOut) return { ...auth, disconnectRequired: true };
    if (this.context.plan?.needsSignIn) return { state: "signedOut" };
    return auth.state === "connected" && this.context.plan?.planUnavailable ? { ...auth, planUnavailable: true } : auth;
  }

  private refreshAuth() {
    this.authRefresh ??= this.readAuth()
      .then((auth) => this.noteAuth(this.display(auth)))
      .catch(() => this.context.plan?.observe())
      .finally(() => (this.authRefresh = undefined));
  }

  async status(fresh = false): Promise<AuthState> {
    const auth = this.display(await this.readAuth(fresh));
    this.noteAuth(auth);
    return auth;
  }

  /**
   * Relays the URL of T3's sign-in, starting one unless one is already waiting for him. Until T3's
   * flow leaves the in-progress phases, or the hold's cap passes, the helper stays busy: T3's
   * loopback callback must outlive idle exit. A sign-in he has already finished has no page to open.
   */
  async connect() {
    if (this.signIn?.phase === "verifying") fail("stale", "ChatGPT sign-in is already finishing.");
    if (this.signedIn || this.context.plan?.needsSignOut) {
      const current = await this.status(true);
      if (this.context.plan?.needsSignOut) {
        this.context.changed(current, false);
        fail("authRequired", "Disconnect ChatGPT on this Mac before signing in again.");
      }
      if (current.state !== "signedOut") fail("stale", "ChatGPT sign-in is already finishing.");
    }
    const url = await this.context.call(async (client) => {
      const hold = this.signIn ?? (await this.startSignIn(client));
      const relayed = await within(hold.link, SIGN_IN_URL_WAIT_MS);
      if (relayed === null) {
        this.releaseSignIn(hold);
        this.context.log("refused a sign-in URL that is not a bare https://auth.openai.com link");
        if (hold.flowId) {
          await client
            .call(client.rpc["provider.auth.cancel"]({ instanceId: CODEX, flowId: hold.flowId }))
            .catch((error) => this.context.log(`sign-in cancel refused: ${tagOf(error)}`));
        }
      }
      return this.signIn === hold ? relayed : undefined;
    }, "Could not start ChatGPT sign-in.");
    if (!url) fail("unavailable", "Could not start ChatGPT sign-in.");
    return { result: { url } };
  }

  private async startSignIn(client: T3Client): Promise<SignInHold> {
    this.signedIn = false;
    const started = await client.call(client.rpc["provider.auth.start"]({ instanceId: CODEX, methodId: "chatgpt" }));
    let found!: (link: string | null | undefined) => void;
    const link = new Promise<string | null | undefined>((resolve) => (found = resolve));
    let unsubscribe: (() => Promise<void>) | undefined;
    const hold: SignInHold = {
      phase: started.phase,
      flowId: started.flowId,
      link,
      cancel: async () => unsubscribe?.(),
      timer: setTimeout(() => this.releaseSignIn(hold), this.signInHoldMs),
    };
    const ended = () => {
      found(undefined);
      this.releaseSignIn(hold);
    };
    const onState = (state: { phase: string; authorizationUrl: string | null; interaction?: unknown }) => {
      hold.phase = state.phase;
      const candidate = signInLink(state);
      if (candidate !== undefined) found(candidate);
      if (SIGN_IN_IN_PROGRESS.has(state.phase)) return;
      if (state.phase === "succeeded" && this.signIn === hold) {
        this.signedIn = true;
        if (this.context.plan?.needsSignIn) {
          this.context.plan.signedIn();
          void this.status(true).catch(() => this.context.plan?.observe());
        }
      }
      ended();
    };
    this.signIn = hold;
    onState(started);
    unsubscribe = client.subscribe(client.rpc["provider.auth.subscribe"]({ instanceId: CODEX }), onState, ended);
    if (this.context.closing()) this.releaseSignIn(hold);
    if (this.signIn !== hold) void unsubscribe().catch(() => {});
    return hold;
  }

  /** Ends the sign-in hold (only `owner`'s, when given) and lets idle exit apply again. */
  releaseSignIn(owner?: SignInHold) {
    const hold = this.signIn;
    if (!hold || (owner && hold !== owner)) return;
    this.signIn = undefined;
    clearTimeout(hold.timer);
    void hold.cancel().catch(() => {});
    this.context.idle();
  }

  async disconnect(): Promise<AuthState> {
    this.releaseSignIn();
    this.signedIn = false;
    const plan = this.context.plan;
    const version = plan?.refusalVersion ?? 0;
    const result = await this.context.call(
      (client) => client.call(client.rpc["provider.auth.logout"]({ instanceId: CODEX })),
      "Could not sign out.",
    );
    if (result.phase !== "idle") return fail("unavailable", "Could not sign out. Try disconnecting again.");
    const auth = await this.readAuth(true);
    if (auth.state !== "signedOut") return fail("unavailable", "Could not confirm sign-out. Try disconnecting again.");
    plan?.signedOut(version);
    this.noteAuth(auth);
    return auth;
  }
}
