#!/usr/bin/env node
// The owner's command line for Remy's brain on its public URL: read accounts, usage, installs, feedback and crash
// reports, and run the admit backfill. It needs the brain's CLI_TOKEN secret in REMY_CLI_TOKEN, for example from the
// Keychain:
//   REMY_CLI_TOKEN=$(security find-generic-password -s remy-cli-token -w) node scripts/admin.mjs feedback
// Inviting, reissuing, revoking, owner codes and bind-owner are on the dashboard (remy-admin), which reaches the brain
// only through its BrainAdmin service binding; the public URL refuses them (403 binding_only).
//
//   accounts                   every account, whether its code is used, whether a Mac is signed in and whether it's revoked
//   usage                      today's spend (UTC): every tester together against the beta's cap, the owner, each home
//   installs [home]            every signed-in install (its token's SHA-256) and its home: owner, an account, or all
//   admit [--dry]              the backfill: give every known install its tier at jarvis-keys and read it back
//   feedback [--limit N]       the newest feedback
//   crashes [--limit N]        the newest crash and hang reports
//   crash <id>                 one report with its MetricKit payload, as JSON
const BRAIN = process.env.REMY_BRAIN_URL ?? "https://remy-brain.gokayakusa.workers.dev";
const token = process.env.REMY_CLI_TOKEN;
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
  console.error("Set REMY_CLI_TOKEN to the brain's CLI_TOKEN secret.");
  process.exit(2);
}
const limit = flag("limit") ?? "50";
switch (command) {
  case "accounts":
    for (const row of (await call("GET", "/admin/accounts")).accounts) {
      console.log([row.id, safe(row.name ?? "-"), row.used ? "code used" : "code unused", row.signedIn ? "signed in" : "signed out", row.revoked ? "revoked" : "active", new Date(row.at).toISOString().slice(0, 10)].join("\t"));
    }
    break;
  case "usage": {
    const usage = await call("GET", "/admin/usage");
    const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
    console.log(`${usage.day}  testers ${dollars(usage.testers)} of ${dollars(usage.caps.all)} (each ${dollars(usage.caps.home)})  owner ${dollars(usage.owner)}`);
    for (const row of usage.homes) console.log(`  ${row.home}\t${dollars(row.cents)}`);
    break;
  }
  case "installs":
    for (const row of (await call("GET", `/admin/installs${rest[0] ? `?home=${encodeURIComponent(rest[0])}` : ""}`)).installs) {
      console.log([row.install, row.home, new Date(row.at).toISOString().slice(0, 10)].join("\t"));
    }
    break;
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
    console.error("Usage: admin.mjs accounts | usage | installs [home] | admit [--dry] | feedback [--limit N] | crashes [--limit N] | crash <id>\nInvite, reissue, revoke, owner-code and bind-owner are on the dashboard.");
    process.exit(2);
}
