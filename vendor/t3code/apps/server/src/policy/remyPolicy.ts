import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";

const locked = (value: unknown) => ({ value, locked: true });

/**
 * Remy's built-in policy. The helper always runs under it and reads no policy file, so nothing on
 * the machine (including another T3 Code install's policy) can widen it.
 */
export const REMY_POLICY: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Remy",
  settings: {
    defaultRuntimeMode: locked("approval-required"),
    enableProviderUpdateChecks: locked(false),
    autoUpdateProviders: locked(false),
    promptSuggestionsEnabled: locked(false),
    enableAgentBrowserAccess: locked(false),
    enablePreviewTunnel: locked(false),
    keepAwakeWhileAgentsWork: locked(false),
    continueThreadsAfterServerUpdate: locked(false),
    guestSharingEnabled: locked(false),
    workflowsEnabled: locked(false),
    mcpGatewayEnabled: locked(false),
    backgroundCompactionEnabled: locked(false),
    idleCompaction: locked("off"),
    enableDeviceSupport: locked(false),
    enableAgentDeviceAccess: locked(false),
    agentFeedback: locked({ mode: "off" }),
  },
  limits: {
    maxRuntimeMode: "approval-required",
    clients: ["desktop"],
    connect: false,
    webhookTasks: false,
    telemetry: false,
    browserCookieImport: false,
    previewTunnel: false,
    worktreeLayoutCommands: false,
    linkedEnvironments: false,
    providers: { allowedDrivers: [ProviderDriverKind.make("codex")] },
    updates: { mode: "off" },
  },
};
