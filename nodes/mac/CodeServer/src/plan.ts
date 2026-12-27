import type { ServerConfig } from "@t3tools/contracts";
import { fail, type TurnOutcome } from "./protocol.ts";

export type CodexRoute = "managed" | "refused" | "limited" | undefined;
type Provider = ServerConfig["providers"][number];

export class CodexPlan {
  private current: CodexRoute;
  private denied: CodexRoute;

  private readonly changed: (route: CodexRoute) => void;

  constructor(changed: (route: CodexRoute) => void) {
    this.changed = changed;
  }

  private set(route: CodexRoute) {
    if (route === this.current) return;
    this.current = route;
    this.changed(route);
  }

  observe(provider?: Provider) {
    if (provider?.auth.status === "unauthenticated") this.denied = undefined;
    if (!provider?.enabled || !provider.installed || provider.auth.status !== "authenticated") return this.set(undefined);
    if (provider.driver !== "codex" || provider.instanceId !== "codex" || provider.status !== "ready" ||
        provider.auth.type !== "chatgpt" || provider.auth.subscriptionSharing !== true || provider.modelsRetained ||
        !provider.models.length) return this.set("refused");
    this.set(this.denied ?? "managed");
  }

  ended(outcome: TurnOutcome) {
    if (outcome === "authenticationRequired" || outcome === "limitReached") {
      this.denied = outcome === "limitReached" ? "limited" : "refused";
      this.set(this.denied);
    }
  }

  get needsSignOut() {
    return this.denied !== undefined;
  }

  requireCurrent() {
    if (this.current === "limited") return fail("limitReached", "Check Usage in ChatGPT. Reconnect in Create once your limit resets.");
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
