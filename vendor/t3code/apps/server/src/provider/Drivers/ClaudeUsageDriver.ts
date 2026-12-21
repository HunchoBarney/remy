import { ClaudeSettings, ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

/**
 * Remy runs no Claude driver. This keeps only the transcript usage reader, so usage totals still
 * count Claude Code's local transcripts; creating an instance always fails.
 */
export const ClaudeUsageDriver: ProviderDriver<ClaudeSettings, never, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: ({ instanceId }) =>
    Effect.fail(
      new ProviderDriverError({
        driver: DRIVER_KIND,
        instanceId,
        detail: "Claude is not available in Remy's Code helper.",
      }),
    ),
};
