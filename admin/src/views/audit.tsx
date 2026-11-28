import type { AuditEntry } from "../../shared/types.ts";
import { Card, Empty, Loading, Pill } from "../components/ui.tsx";
import { useResource } from "../lib/api.ts";
import { time } from "../lib/format.ts";

const ACTIONS: Record<string, string> = {
  "invite.issue": "Issue invite",
  "invite.reissue": "New code",
  "account.revoke": "Revoke and delete",
  "install.revoke": "Sign out a device",
  "owner.code": "Add a Mac to your home",
  "install.owner": "Add a device to your home",
  "approvals.passkey.add": "Add a passkey for trusting devices",
  "approvals.passkey.remove": "Remove a passkey for trusting devices",
  "approvals.key.trust": "Trust a device's key",
  "passkey.verify": "Touch ID",
  "feedback.read": "Mark feedback read",
  "crashes.seen": "Saw crash reports",
  "home.allowance": "Extra allowance today",
  "account.plan": "Change plan",
};
const TONE = { started: "neutral", ok: "green", refused: "red", failed: "red" } as const;

export function AuditView() {
  const { data, error, reload } = useResource<{ entries: AuditEntry[] }>("/api/audit");
  if (!data) return <Loading error={error} retry={reload} />;
  return (
    <Card title="Every action, newest first">
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[720px] table-fixed text-left text-[13px]">
          <thead className="text-[12px] text-muted">
            <tr className="[&>th]:pb-2">
              <th className="w-44 pl-5 font-medium">Time</th>
              <th className="w-48 font-medium">Action</th>
              <th className="font-medium">Account</th>
              <th className="w-24 font-medium">Result</th>
              <th className="w-48 pr-5 font-medium">Detail</th>
            </tr>
          </thead>
          <tbody>
            {data.entries.map((entry) => (
              <tr key={entry.id} className="border-t border-line">
                <td className="w-40 py-3 pl-5 text-muted">{time(entry.at)}</td>
                <td className="font-medium">{ACTIONS[entry.action] ?? entry.action}</td>
                <td className="truncate font-mono text-[12px] text-muted">{entry.target ?? ""}</td>
                <td><Pill tone={TONE[entry.outcome]}>{entry.outcome}</Pill></td>
                <td className="pr-5 text-muted">{entry.detail ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!data.entries.length && <Empty>Nothing yet</Empty>}
      </div>
    </Card>
  );
}
