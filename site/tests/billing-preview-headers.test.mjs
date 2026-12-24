import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the generated Worker config opts static assets into noindex", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "remy-preview-headers-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "dist", "client"), { recursive: true });
  await mkdir(join(cwd, "dist", "server"), { recursive: true });
  await writeFile(
    join(cwd, "dist", "client", "index.html"),
    "<h1>Fixture</h1>",
  );
  const script = fileURLToPath(
    new URL("../scripts/write-headers.mjs", import.meta.url),
  );

  for (const [config, noindex] of [
    [{}, false],
    [{ vars: { STAGING_BILLING: "production" } }, false],
    [{ vars: { STAGING_BILLING: "stripe-test" } }, true],
  ]) {
    await writeFile(
      join(cwd, "dist", "server", "wrangler.json"),
      JSON.stringify(config),
    );
    execFileSync(process.execPath, ["--experimental-strip-types", script], {
      cwd,
    });
    const headers = await readFile(
      join(cwd, "dist", "client", "_headers"),
      "utf8",
    );
    assert.equal(
      headers.startsWith("/*\n") &&
        /^  X-Robots-Tag: noindex, nofollow$/m.test(headers),
      noindex,
    );
    assert.match(headers, /^\/\n  Content-Security-Policy:/m);
  }
});
