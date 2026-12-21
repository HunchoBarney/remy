import { CodexSettings, ProviderDriverKind } from "@t3tools/contracts";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import type * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as ServerConfig from "../../config.ts";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type { CodexAdapterDriverEnv } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import { codexUsageReader } from "./codexUsage.ts";
import type * as CodexInstallation from "../CodexInstallation.ts";
import type * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import type * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import type * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");

export type CodexDriverEnv =
  | CodexAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation
  | CodexManagedTokenBroker.CodexManagedTokenBroker;

export const CodexDriver: ProviderDriver<
  CodexSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory | ServerConfig.ServerConfig
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  // Remy runs Codex only through Sign in with ChatGPT token sharing in a private home. The
  // CLI-login path (Codex's own login, the ~/.codex and shadow homes, reset-credit redemption)
  // is not part of this build.
  create: (input) => makeManagedCodexProvider(input),
};
