import { assert, it } from "@effect/vitest";

import { codexAuthCallbackPage } from "../provider/CodexAuthCallbackPage.ts";

it("the sign-in page says how it went and to go back to Remy, and leads nowhere else", () => {
  const signedIn = codexAuthCallbackPage(true, undefined, "nonce");
  assert.include(
    signedIn,
    "<h1>You&#39;re signed in</h1><p>Go back to Remy. You can close this tab.</p>",
  );
  const failed = codexAuthCallbackPage(false, undefined, "nonce");
  assert.include(
    failed,
    "<h1>Sign-in couldn&#39;t finish</h1><p>Go back to Remy and try signing in again.</p>",
  );
  for (const page of [signedIn, failed]) {
    assert.notInclude(page, "href=");
    assert.notInclude(page, "http-equiv");
  }
});
