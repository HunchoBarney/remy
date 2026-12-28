import type { ServerConfig } from "@t3tools/contracts";
import { ProtocolError, fail, type TurnOutcome } from "./protocol.ts";
import type { CodexBlock, State } from "./harness/state.ts";

export type CodexRoute = "managed" | CodexBlock | undefined;
type Provider = ServerConfig["providers"][number];

export const planRefusal = (error: unknown) => error instanceof ProtocolError &&
  (error.code === "authRequired" || error.code === "limitReached" || error.extra.reason === "unknownModel" || error.extra.reason === "unknownEffort" || error.extra.reason === "heldQueue");

export class CodexPlan {
  private current: CodexRoute;
  private denied: CodexBlock | undefined;
  private state: State | undefined;
  private awaitingSignIn = false;
  private generation = 0;

  private readonly changed: (route: CodexRoute) => void;

  constructor(changed: (route: CodexRoute) => void) {
    this.changed = changed;
  }

  attach(state: State) {
    this.state = state;
    this.denied = state.codexBlock;
    if (this.denied) this.generation++;
    this.set(undefined);
  }

  get needsSignIn() {
    return this.awaitingSignIn;
  }

  get refusalVersion() {
    return this.generation;
  }

  signedOut(version: number) {
    if (this.generation !== version) return fail("stale", "Disconnect ChatGPT again.");
    if (this.denied) {
      this.state?.clearCodexBlock();
      this.denied = undefined;
      this.awaitingSignIn = true;
    }
    this.set(undefined);
  }

  signedIn() {
    this.awaitingSignIn = false;
  }

  private set(route: CodexRoute) {
    if (route === this.current) return;
    this.current = route;
    this.changed(route);
  }

  observe(provider?: Provider) {
    if (this.denied) return;
    if (this.awaitingSignIn) return this.set(undefined);
    if (!provider?.enabled || !provider.installed || provider.auth.status !== "authenticated") return this.set(undefined);
    if (provider.driver !== "codex" || provider.instanceId !== "codex" || provider.status !== "ready" ||
        provider.auth.type !== "chatgpt" || provider.auth.subscriptionSharing !== true || provider.modelsRetained ||
        !provider.models.length) return this.set("refused");
    this.set("managed");
  }

  ended(outcome: TurnOutcome) {
    if (outcome === "authenticationRequired" || outcome === "limitReached") {
      this.denied = outcome === "limitReached" ? "limited" : "refused";
      this.generation++;
      this.set(this.denied);
      this.state?.blockCodex(this.denied);
    }
  }

  get planUnavailable() {
    return this.current === "refused" && !this.denied;
  }

  get needsSignOut() {
    return this.denied !== undefined;
  }

  requireCurrent() {
    if (this.denied === "limited") return fail("limitReached", "Check Usage in ChatGPT. Disconnect in Create, then sign in again when usage is available.");
    if (this.denied) return fail("authRequired", "Disconnect ChatGPT in Create, then sign in again.");
    if (this.current !== "managed") return fail("authRequired", "Connect ChatGPT with Codex access in Create and enable token sharing.");
  }

  require(provider?: Provider, model?: string): Provider {
    this.observe(provider);
    this.requireCurrent();
    if (!provider) return fail("authRequired", "Connect ChatGPT in Create.");
    if (model && !provider.models.some(({ slug }) => slug === model)) return fail("unsupported", "This model isn't available with your ChatGPT plan.");
    return provider;
  }
}
