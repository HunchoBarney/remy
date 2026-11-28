#!/usr/bin/env node
// The owner's admin command for Remy's brain: invite testers, revoke them, and
// read their feedback and crash reports. It needs the brain's ADMIN_TOKEN
// secret in REMY_ADMIN_TOKEN, for example from the Keychain:
//   REMY_ADMIN_TOKEN=$(security find-generic-password -s remy-admin-token -w) node scripts/admin.mjs feedback
//
//   invite [name]              a new account and its invite code (shown once), good on the first Mac that redeems it
//   reissue <account id>       a new code for that account (shown once): the old one stops working and the Mac holding the
//                              account is signed out; its home and data stay. Off unless the brain has ADMIN_REISSUE=on
//   accounts                   every account, its installs, whether a Mac is signed in and whether it's revoked
//   usage                      today's spend (UTC): every tester together against the beta's cap, the owner, each home
//   revoke <account id>        turn a code off, revoke its Macs at jarvis-keys and delete its apps, memory and history
//   plan <account id> <plan>   put an account on a paid plan (standard, pro, max) or back on the beta's caps (none)
//   installs [home]            every signed-in install (its token's SHA-256) and its home: owner, an account, or all
//   revoke-install <sha256>    unbind one install, the owner's included, revoke it at jarvis-keys and close its socket;
//                              a unique prefix of the hash will do
//   owner-code                 a one-time code (15 minutes) that signs one Mac in to the owner's home
//   bind-owner <sha256>        put one install (its token's full SHA-256) in the owner's home as a developer, without a code
//                              (owner-code and bind-owner answer 403 unless the brain has ADMIN_OWNER_GRANT=on)
//   admit [--dry]              the backfill: give every known install its tier at jarvis-keys and read it back
//   feedback [--limit N]       the newest feedback
//   crashes [--limit N]        the newest crash and hang reports
//   crash <id>                 one report with its MetricKit payload, as JSON
const BRAIN = process.env.REMY_BRAIN_URL ?? "https://remy-brain.gokayakusa.workers.dev";
const token = process.env.REMY_ADMIN_TOKEN;
const [command, ...rest] = process.argv.slice(2);
const has = (name) => {
  const at = rest.indexOf(`--${name}`);
  if (at !== -1) rest.splice(at, 1);
  return at !== -1;
};
// Text from testers never reaches the terminal with its control characters (ESC, OSC and the rest), so it can't
// rewrite the screen, set the clipboard or plant links.
const safe = (value) => String(value ?? "").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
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
    const name = rest.join(" ").trim() || undefined;
    const { code, account } = await call("POST", "/admin/invites", { name });
    console.log(`${code}  (${account.id}${account.name ? `, ${account.name}` : ""}, one Mac)`);
    break;
  }
  case "reissue": {
    const { code, account, signedOut } = await call("POST", `/admin/accounts/${encodeURIComponent(rest[0] ?? "")}/code`);
    console.log(`${code}  (${account.id}${account.name ? `, ${safe(account.name)}` : ""}, one Mac; the old code no longer works${signedOut ? " and its Mac is signed out" : ""})`);
    break;
  }
  case "accounts":
    for (const row of (await call("GET", "/admin/accounts")).accounts) {
      console.log([row.id, safe(row.name ?? "-"), row.used ? "code used" : "code unused", row.signedIn ? "signed in" : "signed out", row.revoked ? "revoked" : "active", new Date(row.at).toISOString().slice(0, 10)].join("\t"));
    }
    break;
  case "usage": {
    const usage = await call("GET", "/admin/usage");
    const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
    console.log(`${usage.day}  testers ${dollars(usage.testers)} of ${dollars(usage.caps.all)} (each ${dollars(usage.caps.home)})  owner ${dollars(usage.owner)}`);
    for (const row of usage.homes) {
      const plan = row.plan ? `\t${row.plan.plan} ${row.plan.percent}% (month ${dollars(row.plan.budget.cents)} of ${dollars(row.plan.budget.limit)}, today ${dollars(row.plan.today.cents)} of ${dollars(row.plan.today.guard)} guard, speed ${dollars(row.plan.speed.cents)} of ${dollars(row.plan.speed.allowance)}, ${row.plan.tasks} big jobs)` : "";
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
  case "installs":
    for (const row of (await call("GET", `/admin/installs${rest[0] ? `?home=${encodeURIComponent(rest[0])}` : ""}`)).installs) {
      console.log([row.install, row.home, new Date(row.at).toISOString().slice(0, 10)].join("\t"));
    }
    break;
  case "revoke-install": {
    const prefix = (rest[0] ?? "").toLowerCase();
    const matches = prefix.length >= 8 ? (await call("GET", "/admin/installs")).installs.filter((row) => row.install.startsWith(prefix)) : [];
    if (matches.length !== 1) {
      console.error(matches.length ? "That prefix matches more than one install." : "No signed-in install starts with that (give at least 8 characters).");
      process.exit(1);
    }
    console.log(await call("POST", `/admin/installs/${matches[0].install}/revoke`));
    break;
  }
  case "bind-owner":
    console.log(await call("POST", `/admin/installs/${encodeURIComponent((rest[0] ?? "").toLowerCase())}/owner`));
    break;
  case "owner-code": {
    const { code, expires } = await call("POST", "/admin/owner-code");
    console.log(`${code}  (signs one Mac in to the owner's home; good until ${new Date(expires).toISOString()})`);
    break;
  }
  case "admit": {
    const report = await call("POST", `/admin/admit${has("dry") ? "?dry=1" : ""}`);
    if (report.error) {
      console.error(report.error);
      process.exit(1);
    }
    for (const row of report.installs) console.log([row.ok ? "ok" : "FAIL", row.install, `want ${row.want}`, row.error ?? `tier ${row.tier ?? "unset"}${row.revoked ? ", revoked" : ""}`].join("\t"));
    console.log(`${report.dry ? "dry run: " : ""}${report.ok} of ${report.total} installs at their tier`);
    if (report.ok !== report.total) process.exitCode = 1;
    break;
  }
  case "feedback":
    for (const row of (await call("GET", `/admin/feedback?limit=${limit}`)).feedback) {
      console.log(`${safe(row.day)}  ${safe(row.app.version ?? "?")} (${safe(row.app.build ?? "?")})  ${safe(row.os)}  requests: ${safe(row.requests.join(", ")) || "-"}\n  ${safe(row.text).replace(/\n/g, "\n  ")}${row.gaze ? `\n  gaze: ${JSON.stringify(row.gaze)}` : ""}\n`);
    }
    break;
  case "crashes":
    for (const row of (await call("GET", `/admin/crashes?limit=${limit}`)).crashes) {
      console.log([row.id, row.day, `${row.app.version ?? "?"} (${row.app.build ?? "?"})`, row.os ?? "-", row.arch ?? "-", `${Math.round(row.bytes / 1024)} KB`].map(safe).join("\t"));
    }
    break;
  case "crash":
    console.log(JSON.stringify(await call("GET", `/admin/crashes/${encodeURIComponent(rest[0] ?? "")}`), null, 2));
    break;
  default:
    console.error("Usage: admin.mjs invite [name] | reissue <id> | accounts | usage | revoke <id> | plan <id> <standard|pro|max|none> | installs [home] | revoke-install <sha256> | owner-code | bind-owner <sha256> | admit [--dry] | feedback [--limit N] | crashes [--limit N] | crash <id>");
    process.exit(2);
}
