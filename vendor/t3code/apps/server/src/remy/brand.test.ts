import { assert, it } from "@effect/vitest";

import {
  buildCodexInitializeParams,
  codexAppServerEnvironment,
} from "../provider/CodexProvider.ts";

// Codex replay fixtures ignore the client name, so this is the check that Codex is told it is Remy.
it("names Remy to Codex as its client and originator", () => {
  const { clientInfo } = buildCodexInitializeParams();
  assert.strictEqual(clientInfo.name, "Remy");
  assert.strictEqual(clientInfo.title, "Remy");
  assert.strictEqual(codexAppServerEnvironment({}).CODEX_INTERNAL_ORIGINATOR_OVERRIDE, "Remy");
});
