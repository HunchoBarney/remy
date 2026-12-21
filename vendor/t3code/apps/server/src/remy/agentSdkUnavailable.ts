// Remy's helper does not ship Anthropic's agent SDK: Claude runs only as the person's own,
// unmodified CLI with its own login (JARA-360). The build aliases the SDK to this module so any
// Claude code path left in the tree fails closed instead of starting a subscription session.
const unavailable = (): never => {
  throw new Error("Claude sessions are not available in Remy's Code helper.");
};

class Unavailable {
  constructor() {
    unavailable();
  }
}

export const AbortError = Unavailable;
export const DirectConnectError = Unavailable;
export const DirectConnectTransport = Unavailable;
export const FileIndex = Unavailable;
export const InMemorySessionStore = Unavailable;
export const CommandMatcher = Unavailable;
export const BUILTIN_TOOL_NAMES: ReadonlyArray<string> = [];
export const EXIT_REASONS: ReadonlyArray<string> = [];
export const HOOK_EVENTS: ReadonlyArray<string> = [];
export const LEGACY_TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {};
export const ORG_POLICY_LIMIT_PREFIXES: ReadonlyArray<string> = [];
export const USAGE_LIMIT_ERROR_PREFIXES: ReadonlyArray<string> = [];
export const USAGE_TRANSITION_PREFIXES: ReadonlyArray<string> = [];
export const USAGE_WARNING_PREFIXES: ReadonlyArray<string> = [];
export const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = "";
export const createSdkMcpServer = unavailable;
export const deleteSession = unavailable;
export const filterEscalatingDefaultMode = unavailable;
export const foldSessionSummary = unavailable;
export const forkSession = unavailable;
export const getSessionInfo = unavailable;
export const getSessionMessages = unavailable;
export const getSubagentMessages = unavailable;
export const importSessionToStore = unavailable;
export const listSessions = unavailable;
export const listSubagents = unavailable;
export const parseDirectConnectUrl = unavailable;
export const prewarm = unavailable;
export const query = unavailable;
export const renameSession = unavailable;
export const resolveSettings = unavailable;
export const startup = unavailable;
export const tagSession = unavailable;
export const tool = unavailable;
