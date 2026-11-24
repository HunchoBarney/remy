import assert from "node:assert/strict";
import { test } from "node:test";
import { OWNER, route, type Routing, sha256 } from "../src/homes.ts";

const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
const NODE = "a".repeat(64);

function fakes(statuses: Record<string, number> = {}): Routing & { homes: Map<string, string> } {
  const homes = new Map<string, string>();
  return {
    homes,
    checkInstall: async (token) => statuses[token] ?? 200,
    directory: {
      home: async (key) => homes.get(key) ?? null,
      bind: async (key, home) => { if (!homes.has(key)) homes.set(key, home); return homes.get(key)!; },
    },
    ownsNode: async (token) => token === NODE,
  };
}

const connect = (token: string, node?: string) =>
  new Request("https://brain/v1/node", { headers: { authorization: `Bearer ${token}`, ...(node ? { "x-remy-node": node } : {}) } });

test("each new install gets its own home and bills its own token", async () => {
  const routing = fakes();
  const first = await route(connect(install(1)), routing);
  const second = await route(connect(install(2)), routing);
  assert.deepEqual(first, { home: `install:${await sha256(install(1))}`, install: install(1) });
  assert.deepEqual(second, { home: `install:${await sha256(install(2))}`, install: install(2) });
  assert.deepEqual(await route(connect(install(1)), routing), first);
});

test("the owner's old node token binds his install to the owner home, which it keeps", async () => {
  const routing = fakes();
  assert.deepEqual(await route(connect(install(1), NODE), routing), { home: OWNER, install: install(1) });
  assert.deepEqual(await route(connect(install(1)), routing), { home: OWNER, install: install(1) });
  assert.deepEqual(await route(connect(install(2), "b".repeat(64)), routing), { home: `install:${await sha256(install(2))}`, install: install(2) });
});

test("an install already in its own home isn't moved by a node token", async () => {
  const routing = fakes();
  await route(connect(install(1)), routing);
  assert.notEqual((await route(connect(install(1), NODE), routing) as { home: string }).home, OWNER);
});

test("the old app's node token still reaches the owner home on the brain's own billing", async () => {
  const routing = fakes();
  assert.deepEqual(await route(connect(NODE), routing), { home: OWNER });
  assert.deepEqual(await route(connect("b".repeat(64)), routing), { refused: 401, reason: "Unknown node" });
  assert.deepEqual(await route(connect(""), routing), { refused: 401, reason: "Unknown node" });
});

test("unknown and revoked installs are refused, and an unreachable jarvis-keys is a retry", async () => {
  const routing = fakes({ [install(1)]: 401, [install(2)]: 403, [install(3)]: 503 });
  assert.deepEqual(await route(connect(install(1), NODE), routing), { refused: 401, reason: "Unknown install" });
  assert.deepEqual(await route(connect(install(2)), routing), { refused: 403, reason: "Unknown install" });
  assert.deepEqual(await route(connect(install(3)), routing), { refused: 503, reason: "Remy's service is unavailable" });
  assert.equal(routing.homes.size, 0);
});
