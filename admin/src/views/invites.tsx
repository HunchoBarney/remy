import { Plus } from "@phosphor-icons/react";
import { clsx } from "clsx";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import type { Invite, Issued } from "../../shared/types.ts";
import { CodeReveal, Confirm, Sheet } from "../components/dialog.tsx";
import { Button, Card, Empty, Loading, Pill } from "../components/ui.tsx";
import { ApiError, describe, post, useResource } from "../lib/api.ts";
import { ago } from "../lib/format.ts";

const STATUS = { unused: ["Unused", "blue"], redeemed: ["In use", "green"], revoked: ["Revoked", "red"] } as const;

export function InvitesView() {
  const { data, error, reload } = useResource<{ invites: Invite[] }>("/api/invites");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [issued, setIssued] = useState<{ title: string; code: string }>();
  const [confirm, setConfirm] = useState<{ invite: Invite; verb: "reissue" | "revoke" }>();
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading error={error} retry={reload} />;
  const unused = data.invites.filter((row) => row.status === "unused").length;
  const inUse = data.invites.filter((row) => row.status === "redeemed").length;

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
      reload();
    } catch (error) {
      toast.error(describe(error));
      reload();
    } finally {
      setBusy(false);
    }
  };
  const create = (event: FormEvent) => {
    event.preventDefault();
    act(async () => {
      const made = await post<Issued>("/api/invites", { name: name.trim() });
      setCreating(false);
      setName("");
      setIssued({ title: made.account.name ? `Invite for ${made.account.name}` : "New invite", code: made.code });
    });
  };

  return (
    <>
      <Card title={`${inUse} in use · ${unused} unused`} aside={<Button variant="primary" onClick={() => setCreating(true)}><Plus weight="bold" />New invite</Button>}>
        <ul className="mt-3 border-t border-line">
          {data.invites.map((invite) => {
            const [label, tone] = STATUS[invite.status];
            return (
              <li key={invite.id} className={clsx("flex items-center gap-4 border-b border-line px-5 py-3 text-[13px] last:border-0", invite.status === "revoked" && "text-faint")}>
                <span className="min-w-0 flex-1 truncate font-medium">{invite.name ?? <span className="text-faint">Unnamed</span>}</span>
                <Pill tone={tone}>{label}</Pill>
                <span className="w-24 text-right text-muted">{ago(invite.issuedAt)}</span>
                <span className="flex w-44 justify-end gap-2">
                  {invite.status !== "revoked" && <Button onClick={() => setConfirm({ invite, verb: "reissue" })}>{invite.status === "unused" ? "Resend" : "New code"}</Button>}
                  <Button onClick={() => setConfirm({ invite, verb: "revoke" })} className="text-bad">{invite.status === "revoked" ? "Revoke again" : "Revoke"}</Button>
                </span>
              </li>
            );
          })}
        </ul>
        {!data.invites.length && <Empty>No invites yet</Empty>}
      </Card>

      <Sheet open={creating} onOpenChange={setCreating} title="New invite" width={400}>
        <form onSubmit={create} className="grid gap-4 px-6 pt-4 pb-5">
          <input
            autoFocus
            value={name}
            maxLength={60}
            onChange={(event) => setName(event.target.value)}
            placeholder="Name"
            aria-label="Name"
            className="h-10 rounded-[10px] border border-line bg-bg px-3 text-[14px] outline-none transition-[border-color,box-shadow] focus:border-ok focus:shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-ok)_18%,transparent)]"
          />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={busy}>Create</Button>
          </div>
        </form>
      </Sheet>

      <Sheet open={!!issued} onOpenChange={(next) => !next && setIssued(undefined)} title={issued?.title ?? ""}>
        {issued && <CodeReveal code={issued.code} />}
      </Sheet>

      <Confirm
        open={confirm?.verb === "reissue"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title={`New code for ${confirm?.invite.name ?? "this invite"}?`}
        body="The old code stops working and any device still signed in is signed out. Their home and data stay."
        action="Make new code"
        busy={busy}
        onConfirm={() => confirm && act(async () => {
          const made = await post<Issued>(`/api/accounts/${confirm.invite.id}/reissue`);
          setConfirm(undefined);
          setIssued({ title: `New code for ${confirm.invite.name ?? "this invite"}`, code: made.code });
        })}
      />
      <Confirm
        open={confirm?.verb === "revoke"}
        onOpenChange={(next) => !next && setConfirm(undefined)}
        title={`Revoke ${confirm?.invite.name ?? "this invite"}?`}
        body={confirm?.invite.status !== "unused"
          ? "Signs out every device, turns the code off and deletes their home: connected apps, memory and history. This can't be undone."
          : "The code stops working."}
        action="Revoke"
        danger
        busy={busy}
        onConfirm={() => confirm && act(async () => {
          const done = await post<{ installs: number; failed: number }>(`/api/accounts/${confirm.invite.id}/revoke`);
          setConfirm(undefined);
          if (done.failed) throw new ApiError(502, "revoke_incomplete");
          toast.success("Revoked");
        })}
      />
    </>
  );
}
