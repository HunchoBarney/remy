import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";

const locked = (value: unknown) => ({ value, locked: true });

/**
 * The T3 tools a Code task may use: none. A tool not named here can be neither listed nor called,
 * by any task or client, and while the list is empty a task gets no T3 tool access at all.
 *
 * Before naming a tool that starts or steers work (`delegate_task`, `create_threads`,
 * `t3_thread_send` and the like), Remy must show the runs it makes. Their sandbox, Stop and idle
 * exit already hold: see `remy/runSandbox.ts` and the adapter's stray runs.
 */
export const REMY_AGENT_TOOLS: ReadonlyArray<string> = [];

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
    responseStreamingMode: locked("live"),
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
    agentTools: REMY_AGENT_TOOLS,
    providers: { allowedDrivers: [ProviderDriverKind.make("codex")] },
    updates: { mode: "off" },
  },
};
