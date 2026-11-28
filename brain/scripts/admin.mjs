#!/usr/bin/env node
// The owner's admin command for Remy's brain: invite testers, revoke them, and
// read their feedback and crash reports. It needs the brain's ADMIN_TOKEN
// secret in REMY_ADMIN_TOKEN, for example from the Keychain:
//   REMY_ADMIN_TOKEN=$(security find-generic-password -s remy-admin-token -w) node scripts/admin.mjs feedback
//
//   invite [name] [--uses N]   a new invite code (shown once), good on N installs (default 5); one Mac at a time
//   accounts                   every account, its installs, whether a Mac is signed in and whether it's revoked
//   usage                      today's spend (UTC): every tester together against the beta's cap, the owner, each home
//   revoke <account id>        turn a code off and sign out its Macs
//   plan <account id> <plan>   put an account on a paid plan (standard, pro) or back on the beta's caps (none)
//   feedback [--limit N]       the newest feedback
//   crashes [--limit N]        the newest crash and hang reports
//   crash <id>                 one report with its MetricKit payload, as JSON
const BRAIN = process.env.REMY_BRAIN_URL ?? "https://remy-brain.gokayakusa.workers.dev";
const token = process.env.REMY_ADMIN_TOKEN;
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const at = rest.indexOf(`--${name}`);
  return at === -1 ? undefined : rest.splice(at, 2)[1];
};

async function call(method, path, body) {
  const reply = await fetch(`${BRAIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await reply.text();
  if (!reply.ok) {
    console.error(`${method} ${path}: ${reply.status} ${text.trim()}`);
    process.exit(1);
  }
  return JSON.parse(text);
}

if (!token) {
  console.error("Set REMY_ADMIN_TOKEN to the brain's ADMIN_TOKEN secret.");
  process.exit(2);
}
const limit = flag("limit") ?? "50";
switch (command) {
  case "invite": {
    const uses = Number(flag("uses") ?? 5);
    const name = rest.join(" ").trim() || undefined;
    const { code, account } = await call("POST", "/admin/invites", { name, uses });
    console.log(`${code}  (${account.id}${account.name ? `, ${account.name}` : ""}, ${uses} installs)`);
    break;
  }
  case "accounts":
    for (const row of (await call("GET", "/admin/accounts")).accounts) {
      console.log([row.id, row.name ?? "-", `${row.used}/${row.uses} installs`, row.signedIn ? "signed in" : "signed out", row.revoked ? "revoked" : "active", new Date(row.at).toISOString().slice(0, 10)].join("\t"));
    }
    break;
  case "usage": {
    const usage = await call("GET", "/admin/usage");
    const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
    console.log(`${usage.day}  testers ${dollars(usage.testers)} of ${dollars(usage.caps.all)} (each ${dollars(usage.caps.home)})  owner ${dollars(usage.owner)}`);
    for (const row of usage.homes) {
      const plan = row.plan ? `\t${row.plan.plan} ${row.plan.percent}% (tasks ${row.plan.tasks.used}/${row.plan.tasks.limit}, month ${dollars(row.plan.budget.cents)} of ${dollars(row.plan.budget.limit)})` : "";
      console.log(`  ${row.home}\t${dollars(row.cents)}${plan}`);
    }
    break;
  }
  case "revoke":
    console.log(await call("POST", `/admin/accounts/${encodeURIComponent(rest[0] ?? "")}/revoke`));
    break;
  case "plan":
    console.log(await call("POST", `/admin/accounts/${encodeURIComponent(rest[0] ?? "")}/plan`, { plan: rest[1] === "none" ? null : rest[1] }));
    break;
  case "feedback":
    for (const row of (await call("GET", `/admin/feedback?limit=${limit}`)).feedback) {
      console.log(`${row.day}  ${row.app.version ?? "?"} (${row.app.build ?? "?"})  ${row.os ?? ""}  requests: ${row.requests.join(", ") || "-"}\n  ${row.text.replace(/\n/g, "\n  ")}${row.gaze ? `\n  gaze: ${JSON.stringify(row.gaze)}` : ""}\n`);
    }
    break;
  case "crashes":
    for (const row of (await call("GET", `/admin/crashes?limit=${limit}`)).crashes) {
      console.log([row.id, row.day, `${row.app.version ?? "?"} (${row.app.build ?? "?"})`, row.os ?? "-", row.arch ?? "-", `${Math.round(row.bytes / 1024)} KB`].join("\t"));
    }
    break;
  case "crash":
    console.log(JSON.stringify(await call("GET", `/admin/crashes/${encodeURIComponent(rest[0] ?? "")}`), null, 2));
    break;
  default:
    console.error("Usage: admin.mjs invite [name] [--uses N] | accounts | usage | revoke <id> | plan <id> <standard|pro|none> | feedback [--limit N] | crashes [--limit N] | crash <id>");
    process.exit(2);
}
