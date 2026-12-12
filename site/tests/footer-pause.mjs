import assert from "node:assert/strict";

const origin = process.argv[2];
for (const [path, status] of [
  ["/", 200],
  ["/support", 200],
  ["/not-found-example", 404],
  ["/docs/no-such-guide", 404],
]) {
  const response = await fetch(new URL(path, origin));
  assert.equal(response.status, status, path);
  const html = await response.text();
  const footer = html.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/)?.[0];
  assert.ok(footer, `Missing rendered footer on ${path}`);
  assert.equal(footer.includes("Pause motion"), status === 200, path);
}
