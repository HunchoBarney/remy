import assert from "node:assert/strict";
import { test } from "node:test";
import { Catalog, CATALOG_TTL_MS } from "../src/catalog.ts";
import { memorySql } from "./sqlite.ts";

const KITS = [
  { slug: "gmail", name: "Gmail", composio_managed_auth_schemes: ["oauth2"], meta: { logo: "https://logo/gmail.png", description: "Email from Google.", categories: [{ id: "email", name: "Email" }, { id: "productivity", name: "Productivity" }] } },
  { slug: "slack", name: "Slack", composio_managed_auth_schemes: ["oauth2"], meta: { description: "Team chat.", categories: [{ id: "communication", name: "Communication" }] } },
  { slug: "hackernews", name: "Hacker News", no_auth: true, meta: { description: "News for hackers.", categories: [{ id: "news", name: "News" }] } },
  { slug: "salesforce", name: "Salesforce", composio_managed_auth_schemes: [], meta: { description: "CRM. Works with Gmail.", categories: [{ id: "crm", name: "CRM" }] } },
  { slug: "mailchimp", name: "Mailchimp", composio_managed_auth_schemes: ["oauth2"], meta: { description: "Email marketing.", categories: [{ id: "email", name: "Email" }] } },
];

function composio(options: { down?: boolean } = {}) {
  const urls: string[] = [];
  const send = (async (url: string) => {
    urls.push(url);
    if (options.down) return new Response("down", { status: 503 });
    const page = url.includes("cursor=") ? KITS.slice(3) : [{ slug: "composio", name: "Composio", no_auth: true, meta: { categories: [] } }, ...KITS.slice(0, 3)];
    return Response.json({ items: page, next_cursor: url.includes("cursor=") ? null : "c2" });
  }) as unknown as typeof fetch;
  return { send, urls };
}

test("the app browser pages Composio's whole catalog, says how each app signs in, and puts the home's apps first", async () => {
  const { send, urls } = composio();
  const catalog = new Catalog(memorySql(), "key", send);
  const first = await catalog.page({ limit: 2 }, { slack: "connected", salesforce: "error" });
  assert.deepEqual(urls, ["https://backend.composio.dev/api/v3.1/toolkits?sort_by=usage&limit=1000", "https://backend.composio.dev/api/v3.1/toolkits?sort_by=usage&limit=1000&cursor=c2"]);
  assert.deepEqual(first.apps.map((app) => [app.slug, app.status]), [["slack", "connected"], ["salesforce", "error"]]);
  assert.equal(first.total, 5);
  assert.equal(first.next, "2");
  assert.deepEqual(first.categories?.[0], { id: "email", name: "Email", count: 2 });
  const rest = await catalog.page({ limit: 2, cursor: first.next }, { slack: "connected", salesforce: "error" });
  assert.deepEqual(rest.apps.map((app) => [app.slug, app.auth]), [["gmail", "managed"], ["hackernews", "none"]]);
  assert.equal(rest.categories, undefined);
  const all = await catalog.page({}, {});
  assert.deepEqual(all.apps.find((app) => app.slug === "salesforce")?.auth, "unavailable");
  assert.deepEqual(all.apps[0], { slug: "gmail", name: "Gmail", logo: "https://logo/gmail.png", description: "Email from Google.", categories: ["email", "productivity"], auth: "managed" });
  assert.equal(all.next, undefined);
  assert.equal(urls.length, 2);
});

test("a search puts name matches before description matches, and a category narrows it", async () => {
  const catalog = new Catalog(memorySql(), "key", composio().send);
  const found = await catalog.page({ query: "MAIL" }, {});
  assert.deepEqual(found.apps.map((app) => app.slug), ["mailchimp", "gmail", "salesforce"]);
  assert.deepEqual(found.categories, [{ id: "email", name: "Email", count: 2 }, { id: "crm", name: "CRM", count: 1 }, { id: "productivity", name: "Productivity", count: 1 }]);
  const crm = await catalog.page({ query: "gmail" }, {});
  assert.deepEqual(crm.apps.map((app) => app.slug), ["gmail", "salesforce"]);
  const email = await catalog.page({ category: "email" }, {});
  assert.deepEqual([email.apps.map((app) => app.slug), email.total], [["gmail", "mailchimp"], 2]);
  const ready = await catalog.page({ query: "mail", ready: true }, {});
  assert.deepEqual([ready.apps.map((app) => app.slug), ready.total], [["mailchimp", "gmail"], 2]);
  assert.equal(ready.categories?.some((entry) => entry.id === "crm"), false);
});

test("the catalog is fetched once a day; a failed refresh keeps the old one, and with none it fails", async () => {
  let now = 1_000_000;
  const sql = memorySql();
  const up = composio();
  await new Catalog(sql, "key", up.send, () => now).page({}, {});
  now += CATALOG_TTL_MS - 1;
  await new Catalog(sql, "key", up.send, () => now).page({}, {});
  assert.equal(up.urls.length, 2);
  now += 2;
  const down = composio({ down: true });
  assert.equal((await new Catalog(sql, "key", down.send, () => now).page({}, {})).total, 5);
  assert.equal(down.urls.length, 1);
  await assert.rejects(new Catalog(memorySql(), "key", down.send).page({}, {}));
  await assert.rejects(new Catalog(memorySql(), undefined, up.send).page({}, {}));
});

test("a toolkit without a slug is skipped, so it can't break a refresh halfway and leave the old copy half-deleted", async () => {
  const send = (async () => Response.json({ items: [...KITS.slice(0, 2), { name: "Broken" }, null], next_cursor: null })) as unknown as typeof fetch;
  const page = await new Catalog(memorySql(), "key", send).page({}, {});
  assert.deepEqual(page.apps.map((app) => app.slug), ["gmail", "slack"]);
});
