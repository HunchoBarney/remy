import { DurableObject } from "cloudflare:workers";
import { Accounts } from "../accounts.ts";
import {
  admin, type AdminVia, api, type ApiDeps, dropApprovals, finishSignOut, pcJoinGrant, relinkOpen,
  repairInviteDemotions, revokeAll,
} from "../api.ts";
import { ApprovalKeys, fingerprint } from "../approval-keys.ts";
import {
  billingAccounts, billingEnabled, BillingHandoffs, type BillingAction, type BillingResult, billingSession,
  billingSite, type BillingView, fetchBilling,
} from "../billing.ts";
import { Catalog, type CatalogPage, type CatalogRequest } from "../catalog.ts";
import { DeviceKeys, type ProofPurpose, type SentProof } from "../device-keys.ts";
import type { Kind } from "../devices.ts";
import { sha256 } from "../homes.ts";
import { Inbox } from "../inbox.ts";
import { type JoinAsk, Links } from "../links.ts";
import { OwnerPasskeys } from "../passkeys.ts";
import { fencePCJoins, freshInstall, installRecord, sweepPCJoins, type PCJoinDeps } from "../pc-join-api.ts";
import { PCJoins } from "../pc-joins.ts";
import { NOTICE_PERCENT, type Plan } from "../plans.ts";
import { pays, remoteConfirm, remoteYes, remoteYesHome, type RemoteFields, type RemoteStep, type RemoteYes } from "../remote-approval.ts";
import { type Milestone, RequestStats, type TurnRow, type TurnSummary } from "../requests.ts";
import { type Admit, caps, type CallRefusal, landed, type PlanUsage, type Service, Spend } from "../spend.ts";
import { timingLine } from "../turn-timing.ts";
import { CLOUD_TARGET, PRUNE_EVERY_MS, SIGN_OUT_RETRY_MS } from "./constants.ts";
import { installStatus, limitKey, localMacReceiptHome } from "./helpers.ts";
import type { SharedEnv, JoinOffer } from "./types.ts";

/**
 * Which home each install belongs to, by the SHA-256 of its token, and the
 * invited accounts (src/accounts.ts); what testers send the owner
 * (src/inbox.ts); and Composio's app catalog, one copy for every home.
 */
export class Directory extends DurableObject<SharedEnv> {
  private readonly sql = this.ctx.storage.sql;
  private readonly apps = new Catalog(this.sql, this.env.COMPOSIO_API_KEY);
  private readonly accounts = new Accounts(this.sql);
  private readonly devices = new DeviceKeys(this.sql);
  private readonly approvals = new ApprovalKeys(this.sql);
  private readonly passkeys = new OwnerPasskeys(this.sql);
  private readonly pcJoins = new PCJoins(this.sql, this.accounts, this.devices);
  private readonly links = new Links(this.sql, this.accounts, this.devices, (install) => this.pcJoins.committing(install));
  private readonly inbox = new Inbox(this.sql);
  private readonly billingAllowed = billingAccounts(this.env);
  private readonly spend = new Spend(this.sql, billingEnabled(this.env) ? this.billingAllowed : null);
  private readonly billingHandoffs = billingSite(this.env) ? new BillingHandoffs(this.sql) : undefined;
  private readonly billingReads = new Map<string, Promise<void>>();
  private readonly requests = new RequestStats(this.sql, (home) => this.accounts.revoked(home));
  private alarmWrites = Promise.resolve();
  private readonly removalFlights = new Map<string, Promise<boolean>>();

  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(ctx, env);
    if (env.APPROVAL_RECOVERY !== "on") this.approvals.recovery(false);
  }

  home(install: string): string | null {
    return this.accounts.pendingRelink(install) || this.accounts.deviceRemovalPending(install) || this.pcJoins.committing(install) ? null : this.accounts.home(install);
  }

  private async syncBilling(account: string, fresh = false): Promise<void> {
    const binding = this.env.KEYS_ADMIN;
    if (!binding || !this.billingAllowed.includes(account) || this.accounts.revoked(account)) return;
    const reading = this.billingReads.get(account);
    if (reading) return reading;
    const beta = this.spend.billingView(account)?.grant_source === "beta";
    if (!fresh && !beta && this.spend.billingChecked(account, Date.now() - 5_000)) return;
    const refresh = fetchBilling(binding, account).then((snapshot) => {
      if (snapshot && !this.accounts.revoked(account)) this.spend.syncBilling(snapshot);
      else if (beta) this.spend.invalidateBilling(account);
    }).finally(() => this.billingReads.delete(account));
    this.billingReads.set(account, refresh);
    return refresh;
  }

  async billingUsage(account: string): Promise<{ billing: BillingView | null; usage: PlanUsage | null }> {
    await this.syncBilling(account, true);
    return { billing: this.spend.billingView(account), usage: this.spend.planUsage(account) ?? null };
  }

  async openBilling(install: string, action: BillingAction | { action: "site" }): Promise<BillingResult> {
    const account = this.accounts.account(install)?.id;
    if (!account || !this.billingAllowed.includes(account) || this.home(install) !== account) return { error: "billing_unavailable" };
    if (action.action !== "site") {
      return this.env.KEYS_ADMIN ? billingSession(this.env.KEYS_ADMIN, account, action) : { error: "billing_unavailable" };
    }
    const url = billingSite(this.env);
    const code = url && await this.billingHandoffs?.mint(install, account, () => this.home(install) === account && !this.accounts.revoked(account));
    if (!url || !code) return { error: "billing_unavailable" };
    url.hash = code;
    return { url: url.href };
  }

  async redeemBilling(code: unknown, action: BillingAction): Promise<BillingResult> {
    const entry = await this.billingHandoffs?.take(code);
    if (!entry || !this.billingAllowed.includes(entry.account) || this.home(entry.install) !== entry.account || this.accounts.revoked(entry.account)) return { error: "expired" };
    const install = await this.env.KEYS_ADMIN?.getInstall({ tokenHash: entry.install }).catch(() => null);
    if (!install?.ok || install.revoked || install.account !== entry.account) return { error: "expired" };
    return this.openBilling(entry.install, action);
  }

  async remotePushAllowed(home: string, install: string): Promise<boolean> {
    if (!this.env.KEYS_ADMIN || this.accounts.home(install) !== home || this.accounts.pinned(install) !== "ios") return false;
    const state = await this.env.KEYS_ADMIN.getInstall({ tokenHash: install });
    return state.ok && !state.revoked && this.accounts.home(install) === home && this.accounts.pinned(install) === "ios";
  }

  private remoteInHome(step: RemoteStep): boolean {
    const keyed = (install: string) => this.home(install) === step.home && this.devices.key(install) !== null;
    return remoteYesHome(this.env.REMOTE_YES_HOMES, step.home)
      && keyed(step.requester) && (step.target === CLOUD_TARGET || keyed(step.target));
  }

  async prepareRemote(step: RemoteStep): Promise<RemoteFields | null> {
    if (!this.remoteInHome(step) || (pays(step) && this.env.APPROVAL_KEYS !== "on")) return null;
    const fields = await remoteConfirm(this.approvals, step);
    return this.remoteInHome(step) ? fields : null;
  }

  async verifyRemote(step: RemoteStep & RemoteFields, signature: unknown): Promise<RemoteYes> {
    if (!this.remoteInHome(step)) return "refused";
    const verdict = await remoteYes(this.approvals, step, signature, this.env.APPROVAL_KEYS === "on");
    return this.remoteInHome(step) ? verdict : "refused";
  }

  /** A device link code for the signed-in install `by` to show (src/links.ts). */
  linkMint(by: string) {
    return this.links.mint(by, undefined, this.env.ACCOUNT_STATE === "on");
  }

  /**
   * The minting device's Allow or Deny for a join; null when there's nothing to decide. An Allow registers the device key
   * the new install claimed with, and one that carries the minting device's endorsement trusts its pending approval key
   * (D-1); without one the key stays pending, never trusted on first use.
   */
  async linkDecide(link: string, by: string, shown: string, allowed: boolean, endorse?: { nonce?: unknown; signature?: unknown }): Promise<{ install: string; home: string; kind?: Kind; name: string; endorsed: boolean } | null> {
    const decided = this.links.decide(link, by, shown, allowed);
    if (!decided) return null;
    const pending = allowed && endorse ? this.approvals.pending(decided.install) : null;
    const endorsed = pending?.home === decided.home
      && (await this.approvals.endorse(by, decided.home, { install: decided.install, key_sha256: pending.keySha, nonce: endorse!.nonce, signature: endorse!.signature },
        Date.now(), () => !this.accounts.retired(decided.install) && !this.accounts.retired(by))) !== null;
    return { ...decided, endorsed };
  }

  async pcJoinMint(by: string, key: string, home: string) {
    if (this.env.PC_SIGN_IN !== "on") return { error: "not_allowed" };
    const install = await installRecord(this.env.KEYS_ADMIN, by);
    return install?.ok && !install.revoked ? this.pcJoins.mint(by, key, home) : { error: "unavailable" };
  }

  async pcJoinDecide(link: string, by: string, key: string, home: string, shown: string, allow: boolean) {
    if (this.env.PC_SIGN_IN !== "on") return null;
    const ticket = this.pcJoins.get(link);
    if (!ticket?.applicant || ticket.issuer !== by || ticket.issuer_key !== key || ticket.home !== home || !this.pcJoins.eligible(ticket.applicant)) return null;
    const [issuer, applicant] = await Promise.all([installRecord(this.env.KEYS_ADMIN, by), installRecord(this.env.KEYS_ADMIN, ticket.applicant)]);
    if ((issuer?.ok && issuer.revoked) || (applicant?.ok && applicant.revoked) || this.pcJoins.applicantRetired(ticket.applicant) || !this.pcJoins.issuerLive(ticket)) {
      this.pcJoins.change(ticket.id, "pending", "revoked");
      return null;
    }
    if (!issuer?.ok || !freshInstall(applicant) || !this.pcJoins.eligible(ticket.applicant)) return null;
    return this.pcJoins.decide(ticket, by, shown, allow);
  }

  /** The joins still waiting on device `by`, as it's asked them. */
  linkAsks(by: string, pcKey?: string): JoinOffer[] {
    return [...this.links.asks(by).map((ask) => this.offer(ask)),
      ...(pcKey && this.env.PC_SIGN_IN === "on" ? this.pcJoins.asks(by, pcKey) : [])];
  }

  /**
   * A join as the minting device is asked it: a device that holds a trusted approval key also gets an endorse nonce and
   * the new install's pending key to sign over with its Allow (D-1).
   */
  private offer(ask: JoinAsk, now = Date.now()): JoinOffer {
    if (!this.approvals.trusted(ask.by, ask.home)) return ask;
    const pending = this.approvals.pending(ask.install, now);
    if (pending?.home !== ask.home) return ask;
    const issued = this.approvals.nonce(ask.by, "endorse", Math.max(ask.expires - now, 1), now);
    return issued ? { ...ask, approval: { nonce: issued.nonce, expires: issued.expires, key_sha256: pending.keySha, fingerprint: fingerprint(pending.keySha) } } : ask;
  }

  /** A home's installs with when each was bound and its kind. */
  homeInstalls(home: string): { install: string; at: number; kind: string | null }[] {
    return this.accounts.installs(home).map(({ install, at, kind }) => ({ install, at, kind }));
  }

  /** Takes an install out of `home` from another of its devices: revoked at jarvis-keys first, then unbound, and its keys forgotten. */
  async deviceRemove(home: string, install: string, adminRemoval = false): Promise<"removed" | "not_found" | "unavailable"> {
    const pending = this.accounts.deviceRemovalPending(install);
    if (this.env.PC_SIGN_IN !== "on" && !pending && !this.pcJoins.pending().some((ticket) => ticket.issuer === install && ticket.authorization)) {
      if (this.accounts.home(install) !== home) return "not_found";
      if (await revokeAll(this.env.KEYS_ADMIN, [install])) return "unavailable";
      if (adminRemoval && !(await this.leftHome(home, install))) return "unavailable";
      this.accounts.unbind(install);
      this.devices.forget([install]);
      if (adminRemoval) await dropApprovals(this.deps(), [install]);
      else this.approvals.forget([install]);
      return "removed";
    }
    if (!this.accounts.startDeviceRemoval(install, home)) return "not_found";
    return await this.removeDevice(home, install, !pending, false, adminRemoval) ? "removed" : "unavailable";
  }

  /** Has `home` retire an install it didn't remove itself, connected or not; false when it couldn't yet. */
  private async leftHome(home: string, install: string): Promise<boolean> {
    try {
      await this.env.HOME.get(this.env.HOME.idFromName(home)).installSignedOut(install);
      return true;
    } catch {
      console.error(JSON.stringify({ event: "device_removal_close_failed", install: install.slice(0, 12) }));
      return false;
    }
  }

  private removeDevice(home: string, install: string, justStarted = false, recovering = false, adminRemoval = false): Promise<boolean> {
    const existing = this.removalFlights.get(install);
    if (existing) return existing;
    const operation = Promise.resolve().then(async () => {
      if (!recovering) {
        try { await this.scheduleDirectoryAlarm(SIGN_OUT_RETRY_MS); }
        catch {
          if (justStarted) this.accounts.abandonDeviceRemoval(install, home);
          return false;
        }
      }
      if (!(await fencePCJoins(this.pcJoinDeps(), (ticket) => ticket.issuer === install))) return false;
      if (this.env.KEYS_ADMIN) {
        const state = await this.env.KEYS_ADMIN.revoke({ tokenHash: install }).catch(() => null);
        if (!(state?.ok ? state.revoked : state?.error === "unknown_install")) return false;
      }
      if ((recovering || adminRemoval) && !(await this.leftHome(home, install))) return false;
      this.accounts.finishDeviceRemoval(install, home);
      this.devices.forget([install]);
      this.ctx.waitUntil(dropApprovals(this.deps(), [install]));
      console.log(JSON.stringify({ event: "device_removed", install: install.slice(0, 12) }));
      return true;
    }).finally(() => this.removalFlights.delete(install));
    this.removalFlights.set(install, operation);
    return operation;
  }

  /** The kind of device an install was registered as (src/accounts.ts), or null when it isn't bound; a hello of that kind keeps its name. */
  kindOf(install: string, said: Kind, name?: string): string | null {
    return this.accounts.kind(install, said, name);
  }

  /**
   * A one-time re-link code for a keyless install that's signed in, bound to the key its socket proved (K-02): refused
   * once DEVICE_KEYS is required or when the install has a key already.
   */
  relinkCode(install: string, key: string) {
    if (!relinkOpen(this.env.DEVICE_RELINK_UNTIL, this.env.DEVICE_KEYS === "required")) return { error: "closed" };
    if (this.devices.key(install) !== null) return { error: "keyed" };
    return this.accounts.relinkCode(install, key);
  }

  /** Checks an install's device proof (src/device-keys.ts). A connect never registers a key. */
  async deviceProof(install: string, purpose: ProofPurpose, sent: SentProof) {
    const key = this.devices.key(install);
    const scopedHome = purpose === "node" ? localMacReceiptHome(this.env, install) : undefined;
    const checked = await this.devices.check(install, purpose, sent, !!scopedHome || this.env.DEVICE_KEYS === "required");
    if (purpose !== "node" || (!scopedHome && this.env.PC_SIGN_IN !== "on") || !("keyed" in checked) || !key) return checked;
    const registered = scopedHome ? this.localMacReceiptKey(install, scopedHome) : this.devices.key(install);
    if (registered !== key) return { refused: "device_proof_invalid" as const };
    return { ...checked, registeredKey: key };
  }

  localMacReceiptKey(install: string, home: string): string | null {
    return localMacReceiptHome(this.env, install) === home && this.home(install) === home
      && (this.accounts.pinned(install) ?? "mac") === "mac" && !this.accounts.retired(install) ? this.devices.key(install) : null;
  }

  /** The device key an install registered (base64url P-256 point), or null: screens pin it when a viewer is paired. */
  deviceKey(install: string): string | null {
    return this.devices.key(install);
  }

  /**
   * Whether and how a home may make another model call (src/spend.ts admit), holding `hold` cents of its day when it
   * may: `fast` when the person is waiting on it, `handoff` when it's an agent's.
   */
  async spendCheck(home: string, hold = 0, fast = false, handoff = false): Promise<Admit & { heldAt?: number }> {
    await this.syncBilling(home);
    const heldAt = Date.now();
    const admit = this.spend.admit(home, caps(this.env), hold, { fast, handoff }, heldAt);
    return "refused" in admit ? admit : { ...admit, heldAt };
  }

  /** The plan an account's home is on (src/plans.ts); null on the beta's caps. */
  async plan(home: string): Promise<Plan | null> {
    await this.syncBilling(home);
    return this.spend.plan(home);
  }

  /**
   * A paid home's request ended: counts it when it was a big job (analytics only), and returns its month so far, with
   * whether the month's one usage notice is due now: once the larger of its budget's percent and `livePercent`, the share
   * of its Live minutes used, reaches NOTICE_PERCENT; and whether it's on the soft landing, its budget used.
   */
  planFinished(home: string, task: boolean, livePercent = 0): { usage: PlanUsage; notice: boolean; landing: boolean } | undefined {
    const usage = this.spend.finished(home, task);
    return usage && { usage, notice: !usage.payment_due && Math.max(usage.percent, livePercent) >= NOTICE_PERCENT && this.spend.notice(home), landing: !usage.payment_due && landed(usage) };
  }

  /** A paid home's month so far against its plan, for the owner's dashboard; undefined on the beta's caps. */
  planUsage(home: string): PlanUsage | undefined {
    return this.spend.planUsage(home);
  }

  /**
   * Adds what one model call cost to a home's day, and gives back the `hold` its check took at `heldAt`. `premium`,
   * what its faster tier added over Standard, is spent from the day's speed allowance.
   */
  spendCharge(home: string, cents: number, hold = 0, heldAt = Date.now(), premium = 0): void {
    this.spend.settle(home, cents, hold, heldAt, Date.now(), premium);
  }

  /** Takes up to `count` of a home's calls to a paid service for today (src/spend.ts). */
  async callsTake(home: string, service: Service, count: number): Promise<{ granted: number; refused?: CallRefusal }> {
    await this.syncBilling(home);
    return this.spend.take(home, service, count, caps(this.env));
  }

  /** A home's request started, worked in an app, ended, or reached a funnel milestone (src/requests.ts). */
  runStarted(home: string, request: string): void {
    this.requests.started(home, request);
  }

  runWorking(home: string, request: string, app: string): void {
    this.requests.working(home, request, app);
  }

  async requestRecorded(home: string, row: TurnSummary, timing?: unknown): Promise<void> {
    const line = timingLine(timing);
    if (line) console.log(JSON.stringify({ event: "brain_turn", ...line }));
    this.requests.recorded(home, row);
    await this.scheduleDirectoryAlarm(PRUNE_EVERY_MS);
  }

  private scheduleDirectoryAlarm(delay: number): Promise<void> {
    const writing = this.alarmWrites.then(async () => {
      const at = await this.ctx.storage.getAlarm();
      const now = Date.now();
      if (at === null || at > now + delay) await this.ctx.storage.setAlarm(now + delay);
    });
    this.alarmWrites = writing.catch(() => {});
    return writing;
  }

  /**
   * Once a day while any request rollup is kept, drops what is past its 30 days (src/requests.ts); and every minute while
   * a Mac's sign-out hasn't finished, finishes it (src/api.ts finishSignOut).
   */
  async alarm(): Promise<void> {
    const deps = this.deps();
    let pending = false;
    for (const install of this.accounts.signOuts()) if (!(await finishSignOut(deps, install))) pending = true;
    if (this.accounts.signOuts().length) pending = true;
    if (await this.accounts.repairInviteDemotions((home, installs) => repairInviteDemotions(deps, home, installs))) pending = true;
    for (const { install, home } of this.accounts.deviceRemovals()) {
      if (!(await this.removeDevice(home, install, false, true))) pending = true;
    }
    if (await sweepPCJoins(this.pcJoinDeps())) pending = true;
    const kept = this.requests.prune();
    if (pending || kept) await this.scheduleDirectoryAlarm(pending ? SIGN_OUT_RETRY_MS : PRUNE_EVERY_MS);
  }

  milestone(home: string, kind: Milestone): void {
    this.requests.milestone(home, kind);
  }

  /** Sign-in, feedback and crash reports from Macs (src/api.ts). */
  async fetch(request: Request): Promise<Response> {
    return (await api(request, this.deps())) ?? new Response("Not found\n", { status: 404 });
  }

  /** The owner's admin routes (src/api.ts), from the dashboard over BrainAdmin or from admin.mjs on the public URL. */
  admin(request: Request, via: AdminVia): Promise<Response> {
    return admin(request, this.deps(), via);
  }

  private pcJoinDeps(): PCJoinDeps {
    return {
      joins: this.pcJoins,
      devices: this.devices,
      admission: this.env.KEYS_ADMIN,
      checkInstall: installStatus(this.env),
      ip: (request) => sha256(limitKey(request.headers.get("cf-connecting-ip") ?? "")),
      schedule: () => this.scheduleDirectoryAlarm(SIGN_OUT_RETRY_MS),
      grant: (home) => pcJoinGrant(this.deps(), home),
      ask: (ask, key) => this.env.HOME.get(this.env.HOME.idFromName(ask.home)).joinAsk(ask, key),
      added: (home, install) => this.ctx.waitUntil(
        this.env.HOME.get(this.env.HOME.idFromName(home)).deviceAdded(install, "windows", "Windows PC").catch(() => {}),
      ),
    };
  }

  private deps(): ApiDeps {
    return {
      checkInstall: installStatus(this.env),
      ...(this.env.ACCOUNT_STATE === "on" ? { accountStateIP: (request: Request) => sha256(limitKey(request.headers.get("cf-connecting-ip") ?? "")) } : {}),
      accounts: this.accounts,
      devices: this.devices,
      deviceKeysRequired: this.env.DEVICE_KEYS === "required",
      deviceRelinkUntil: this.env.DEVICE_RELINK_UNTIL,
      approvals: this.approvals,
      passkeys: this.passkeys,
      inbox: this.inbox,
      cliToken: this.env.CLI_TOKEN,
      ownerGrant: this.env.ADMIN_OWNER_GRANT === "on",
      pcJoin: this.pcJoinDeps(),
      pcJoinEnabled: this.env.PC_SIGN_IN === "on",
      inviteReplacementReceipts: this.env.INVITE_REPLACEMENT_RECEIPTS === "on",
      signOutEnabled: this.env.ACCOUNT_SIGN_OUT === "on",
      approvalRecovery: this.env.APPROVAL_RECOVERY === "on",
      usage: () => this.spend.usage(caps(this.env)),
      admission: this.env.KEYS_ADMIN,
      billingManaged: billingEnabled(this.env),
      signOut: async (home) => { await this.env.HOME.get(this.env.HOME.idFromName(home)).signOut(); },
      added: (home, install, kind) => this.env.HOME.get(this.env.HOME.idFromName(home)).deviceAdded(install, kind),
      reverify: (home, install, retired) => this.env.HOME.get(this.env.HOME.idFromName(home)).reverify(install, retired),
      removeInstall: (home, install) => this.deviceRemove(home, install, true),
      installSignedOut: (home, install) => this.env.HOME.get(this.env.HOME.idFromName(home)).installSignedOut(install),
      retrySignOuts: () => this.scheduleDirectoryAlarm(SIGN_OUT_RETRY_MS),
      links: this.links,
      askJoin: (ask) => this.env.HOME.get(this.env.HOME.idFromName(ask.home)).joinAsk(this.offer(ask)),
      setPlan: (id, plan) => {
        if (!this.accounts.list().some((account) => account.id === id)) return false;
        this.spend.setPlan(id, plan);
        return true;
      },
      planOf: (id) => this.spend.plan(id),
      trialEndsOf: (id) => this.spend.trialEnds(id),
      topup: async (account, id) => {
        if (!this.accounts.list().some((row) => row.id === account)) return "not_found";
        await this.syncBilling(account, true);
        if (this.accounts.revoked(account)) return "not_found";
        const now = Date.now();
        if (!this.spend.planUsage(account, now)) return "no_plan";
        const { month } = this.spend.topup(account, id, now);
        return { month, usage: this.spend.planUsage(account, now)! };
      },
      usageChanged: (account) => {
        const usage = this.spend.planUsage(account);
        if (usage) this.ctx.waitUntil(this.env.HOME.get(this.env.HOME.idFromName(account)).usageChanged(usage).catch(() => {}));
      },
      requests: {
        stats: this.requests,
        list: (home, filter) => this.env.HOME.get(this.env.HOME.idFromName(home)).turnList(filter) as Promise<TurnSummary[]>,
        get: (home, id) => this.env.HOME.get(this.env.HOME.idFromName(home)).turn(id) as Promise<TurnRow | null>,
        spend: (since) => this.spend.history(since),
      },
      wipe: (home) => this.env.HOME.get(this.env.HOME.idFromName(home)).wipe(home),
      notify: (home, text) => this.env.HOME.get(this.env.HOME.idFromName(home)).announce(text),
    };
  }

  catalog(request: CatalogRequest, statuses: Record<string, "connected" | "needs_auth" | "error">): Promise<CatalogPage> {
    return this.apps.page(request, statuses);
  }
}
