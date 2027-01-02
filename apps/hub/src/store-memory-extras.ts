import { randomUUID } from 'node:crypto';
import type { WorkspaceId } from '@councilit/shared';
import type {
  EmailIntakeJobRecord, PushSubscriptionRecord, QuotaReserveOutcome, RunnerPairingCodeRecord, RunnerTokenRecord,
  Sep3415Subscription, ShareLinkRecord, UserQuotaRecord, WorkspaceGoogleDocsAuthRecord, WorkspaceSettingsRecord,
} from './store-types.js';

export interface MemoryExtrasStoreDeps {
  countActiveRunningCouncils(workspaceId: WorkspaceId): number;
  countRecentCouncilCreations(normEmail: string, sinceMs: number): number;
}

type HostedSpendEvent = { id: string; workspaceId: WorkspaceId; councilId: string; costUsd: number; status: 'reserved' | 'settled'; atMs: number };

const isExpired = (iso: string, nowMs = Date.now()): boolean => { const t = Date.parse(iso); return !Number.isFinite(t) || t <= nowMs; };

export class MemoryExtrasStore {
  private subscriptions = new Map<string, Sep3415Subscription>();
  private runnerPairingCodes = new Map<string, RunnerPairingCodeRecord>();
  private runnerTokens = new Map<string, RunnerTokenRecord>();
  private workspaceSettings = new Map<WorkspaceId, WorkspaceSettingsRecord>();
  private shareLinks = new Map<string, ShareLinkRecord>();
  private workspaceGoogleDocsAuth = new Map<WorkspaceId, WorkspaceGoogleDocsAuthRecord>();
  private workspaceDriveFolders = new Map<WorkspaceId, string | null>();
  private workspaceGoogleAccounts = new Map<WorkspaceId, string | null>();
  private emailIntakeJobs = new Map<string, EmailIntakeJobRecord>();
  private pushSubscriptions = new Map<string, PushSubscriptionRecord>();
  private userQuotas = new Map<string, UserQuotaRecord>();
  private hostedSpendEvents = new Map<string, HostedSpendEvent>();

  constructor(private readonly deps: MemoryExtrasStoreDeps) {}

  private hasWorkspaceIn(maps: ReadonlyArray<Map<string, { workspaceId: WorkspaceId | null }>>, id: WorkspaceId): boolean {
    for (const m of maps) for (const v of m.values()) if (v.workspaceId === id) return true;
    return false;
  }
  hasWorkspaceInUse(id: WorkspaceId): boolean {
    return this.workspaceSettings.has(id) || this.workspaceGoogleDocsAuth.has(id) ||
      this.hasWorkspaceIn([this.runnerTokens, this.runnerPairingCodes, this.shareLinks, this.pushSubscriptions, this.emailIntakeJobs], id);
  }
  hasWorkspaceData(id: WorkspaceId): boolean {
    return this.hasWorkspaceInUse(id) || this.hasWorkspaceIn([this.subscriptions, this.userQuotas, this.hostedSpendEvents], id);
  }
  hasUserQuota(email: string): boolean { return this.userQuotas.has(email.trim().toLowerCase()); }
  setUserQuota(record: UserQuotaRecord): void {
    const norm = record.email.trim().toLowerCase();
    this.userQuotas.set(norm, { ...record, email: norm });
  }

  async saveSubscription(sub: Sep3415Subscription): Promise<void> { this.subscriptions.set(sub.id, { ...sub }); }
  async listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]> {
    return Array.from(this.subscriptions.values())
      .filter((s) => s.active && (workspaceId === undefined || s.workspaceId === workspaceId) && (councilId === undefined || s.councilId === null || s.councilId === councilId))
      .map((s) => ({ ...s }));
  }
  async deleteSubscription(id: string, scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean }): Promise<boolean> {
    const sub = this.subscriptions.get(id);
    if (!sub) return false;
    if (scope && !scope.isGlobalAdmin) {
      if (sub.workspaceId !== scope.workspaceId || (scope.councilId !== null && sub.councilId !== scope.councilId)) return false;
      if (!scope.isOwner && sub.seatId !== scope.seatId) return false;
    }
    return this.subscriptions.delete(id);
  }

  async saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean> {
    const now = Date.now();
    for (const [k, v] of this.runnerPairingCodes.entries()) if (isExpired(v.expiresAt, now)) this.runnerPairingCodes.delete(k);
    if (this.runnerPairingCodes.has(record.codeHash)) return false;
    this.runnerPairingCodes.set(record.codeHash, { ...record });
    return true;
  }
  async consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null> {
    const entry = this.runnerPairingCodes.get(codeHash);
    if (!entry) return null;
    this.runnerPairingCodes.delete(codeHash);
    return isExpired(entry.expiresAt) ? null : { ...entry };
  }
  async saveRunnerToken(record: RunnerTokenRecord): Promise<void> { this.runnerTokens.set(record.tokenHash, { ...record }); }
  async findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null> { const t = this.runnerTokens.get(tokenHash); return t && !t.revokedAt ? { ...t } : null; }
  async listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]> {
    return Array.from(this.runnerTokens.values())
      .filter((t) => !t.revokedAt && (!workspaceId || t.workspaceId === workspaceId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((t) => ({ ...t }));
  }
  async touchRunnerTokenLastSeen(id: string): Promise<void> { for (const t of this.runnerTokens.values()) if (t.id === id && !t.revokedAt) t.lastSeenAt = new Date().toISOString(); }
  async revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean> {
    for (const t of this.runnerTokens.values()) {
      if (t.id === id && !t.revokedAt && (!workspaceId || t.workspaceId === workspaceId)) { t.revokedAt = new Date().toISOString(); return true; }
    }
    return false;
  }

  async getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null> { const rec = this.workspaceSettings.get(workspaceId); return rec ? { ...rec } : null; }
  async upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void> {
    const prev = this.workspaceSettings.get(record.workspaceId);
    this.workspaceSettings.set(record.workspaceId, {
      ...record,
      shareGlobalLeaderboard: record.shareGlobalLeaderboard !== undefined ? Boolean(record.shareGlobalLeaderboard) : Boolean(prev?.shareGlobalLeaderboard),
    });
  }
  async setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void> {
    const prev = this.workspaceSettings.get(workspaceId);
    this.workspaceSettings.set(workspaceId, {
      workspaceId, anthropicModel: prev?.anthropicModel ?? null, openaiModel: prev?.openaiModel ?? null,
      geminiModel: prev?.geminiModel ?? null, shareGlobalLeaderboard: enabled, updatedBy, updatedAt,
    });
  }
  async listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]> { return [...this.workspaceSettings.entries()].filter(([, rec]) => rec.shareGlobalLeaderboard).map(([ws]) => ws); }

  private isShareLinkActive(rec: ShareLinkRecord, nowMs = Date.now()): boolean { return !rec.revokedAt && !isExpired(rec.expiresAt, nowMs); }
  async saveShareLink(record: ShareLinkRecord): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.shareLinks.entries()) if (isExpired(v.expiresAt, now)) this.shareLinks.delete(k);
    this.shareLinks.set(record.tokenHash, { ...record });
  }
  async findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null> { const rec = this.shareLinks.get(tokenHash); return rec && this.isShareLinkActive(rec) ? { ...rec } : null; }
  async listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]> {
    const now = Date.now();
    return Array.from(this.shareLinks.values())
      .filter((l) => l.councilId === councilId && l.workspaceId === workspaceId && this.isShareLinkActive(l, now))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((l) => ({ ...l }));
  }
  async revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean> {
    for (const l of this.shareLinks.values()) {
      if (l.id === id && l.councilId === councilId && l.workspaceId === workspaceId && !l.revokedAt) { l.revokedAt = new Date().toISOString(); return true; }
    }
    return false;
  }

  async getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null> { const r = this.workspaceGoogleDocsAuth.get(workspaceId); return r ? { ...r } : null; }
  async upsertWorkspaceGoogleDocsAuth(record: WorkspaceGoogleDocsAuthRecord): Promise<void> { this.workspaceGoogleDocsAuth.set(record.workspaceId, { ...record }); }
  async deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean> { return this.workspaceGoogleDocsAuth.delete(workspaceId); }
  async getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null> { return this.workspaceDriveFolders.get(workspaceId) ?? null; }
  async getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null> { return this.workspaceGoogleAccounts.get(workspaceId) ?? null; }
  setWorkspaceGoogleAccount(workspaceId: WorkspaceId, email: string | null): void { this.workspaceGoogleAccounts.set(workspaceId, email); }

  async createEmailIntakeJobIfAbsent(job: EmailIntakeJobRecord): Promise<boolean> {
    if (this.emailIntakeJobs.has(job.id) || Array.from(this.emailIntakeJobs.values()).some((j) => j.providerMessageId === job.providerMessageId)) return false;
    this.emailIntakeJobs.set(job.id, { ...job }); return true;
  }
  async attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void> { const j = this.emailIntakeJobs.get(jobId); if (j) j.councilId = councilId; }
  async deleteUnattachedEmailIntakeJob(jobId: string): Promise<void> { const j = this.emailIntakeJobs.get(jobId); if (j && !j.councilId) this.emailIntakeJobs.delete(jobId); }
  async claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null> {
    const j = Array.from(this.emailIntakeJobs.values()).find((x) => x.councilId === councilId && x.status === 'queued');
    if (!j) return null;
    j.status = 'sending'; return { ...j };
  }
  async markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error: string | null = null): Promise<void> {
    const j = this.emailIntakeJobs.get(jobId);
    if (j) { j.status = status; j.error = error; if (status === 'sent') j.sentAt = new Date().toISOString(); }
  }
  async savePushSubscription(r: PushSubscriptionRecord): Promise<boolean> {
    const email = r.userEmail.trim().toLowerCase(), prev = this.pushSubscriptions.get(r.endpoint);
    if (prev && prev.userEmail !== email) return false;
    this.pushSubscriptions.set(r.endpoint, { ...r, userEmail: email }); return true;
  }
  async deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean> {
    const existing = this.pushSubscriptions.get(endpoint);
    if (!existing || (userEmail && existing.userEmail !== userEmail.trim().toLowerCase())) return false;
    return this.pushSubscriptions.delete(endpoint);
  }
  async listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]> {
    return Array.from(this.pushSubscriptions.values()).filter((s) => s.workspaceId === workspaceId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((s) => ({ ...s }));
  }

  async getUserQuota(email: string): Promise<UserQuotaRecord | null> { const q = this.userQuotas.get(email.trim().toLowerCase()); return q ? { ...q } : null; }
  async getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null> { for (const q of this.userQuotas.values()) if (q.workspaceId === workspaceId) return { ...q }; return null; }
  async listUserQuotas(): Promise<UserQuotaRecord[]> {
    return Array.from(this.userQuotas.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((q) => ({ ...q }));
  }
  async upsertUserQuota(record: UserQuotaRecord): Promise<void> { this.setUserQuota(record); }
  async reserveUserCouncilQuota(input: { email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number }): Promise<QuotaReserveOutcome> {
    const norm = input.email.trim().toLowerCase(), q = this.userQuotas.get(norm);
    if (!q) return { ok: true, quota: null, reserved: false };
    if (q.councilsUsed >= q.maxCouncils) return { ok: false, code: 'quota_councils_exhausted', quota: { ...q } };
    if (input.isPaidCloud && q.spendUsd >= q.creditCapUsd) return { ok: false, code: 'quota_credit_exhausted', quota: { ...q } };
    if (this.deps.countActiveRunningCouncils(input.workspaceId) >= input.maxActiveCouncils) return { ok: false, code: 'rate_limited_concurrent', quota: { ...q } };
    if (this.deps.countRecentCouncilCreations(norm, Date.now() - 60 * 60 * 1000) >= input.maxPerHour) return { ok: false, code: 'rate_limited_hourly', quota: { ...q } };
    q.councilsUsed += 1;
    q.updatedAt = new Date().toISOString();
    return { ok: true, quota: { ...q }, reserved: true };
  }
  async refundUserCouncilQuota(email: string): Promise<void> { const q = this.userQuotas.get(email.trim().toLowerCase()); if (q && q.councilsUsed > 0) { q.councilsUsed -= 1; q.updatedAt = new Date().toISOString(); } }

  async claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number; workspaceDailyCapUsd?: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'workspace_daily_cap' | 'credit_cap'; limitUsd: number }> {
    const now = Date.now(), cutoff = now - 24 * 60 * 60 * 1000;
    if (this.hostedSpendEvents.has(input.reservationId)) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
    let globalTotal = 0, wsTotal = 0, wsReserved = 0;
    for (const e of this.hostedSpendEvents.values()) {
      if (e.atMs < cutoff) continue;
      globalTotal += e.costUsd;
      if (e.workspaceId === input.workspaceId) {
        wsTotal += e.costUsd;
        if (e.status === 'reserved') wsReserved += e.costUsd;
      }
    }
    const safeReserve = Number.isFinite(input.reserveUsd) && input.reserveUsd > 0 ? input.reserveUsd : 0;
    if (input.workspaceDailyCapUsd !== undefined && Number.isFinite(input.workspaceDailyCapUsd) && input.workspaceDailyCapUsd > 0) {
      if (wsTotal + safeReserve > input.workspaceDailyCapUsd) {
        return { ok: false, code: 'workspace_daily_cap', limitUsd: input.workspaceDailyCapUsd };
      }
    }
    if (globalTotal + safeReserve > input.dailyCapUsd) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
    const q = [...this.userQuotas.values()].find((item) => item.workspaceId === input.workspaceId);
    if (q && q.spendUsd + wsReserved + safeReserve > q.creditCapUsd) return { ok: false, code: 'credit_cap', limitUsd: q.creditCapUsd };
    this.hostedSpendEvents.set(input.reservationId, { id: input.reservationId, workspaceId: input.workspaceId, councilId: input.councilId, costUsd: safeReserve, status: 'reserved', atMs: now });
    return { ok: true };
  }
  async settleHostedSpendReservation(input: { reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number }): Promise<void> {
    const cost = Number.isFinite(input.actualCostUsd) && input.actualCostUsd > 0 ? input.actualCostUsd : 0;
    const prev = this.hostedSpendEvents.get(input.reservationId);
    if (cost <= 0) { if (prev?.status === 'reserved') this.hostedSpendEvents.delete(input.reservationId); return; }
    if (prev?.status === 'settled') return;
    this.hostedSpendEvents.set(input.reservationId, { id: input.reservationId, workspaceId: input.workspaceId, councilId: input.councilId, costUsd: cost, status: 'settled', atMs: Date.now() });
    for (const q of this.userQuotas.values()) if (q.workspaceId === input.workspaceId) { q.spendUsd += cost; q.updatedAt = new Date().toISOString(); }
  }
  async recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void> {
    await this.settleHostedSpendReservation({ reservationId: `sp_${randomUUID().slice(0, 12)}`, ...input, actualCostUsd: input.costUsd });
  }
  async getGlobalHostedSpendLast24h(): Promise<number> {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    let total = 0;
    for (const e of this.hostedSpendEvents.values()) if (e.atMs >= cutoff) total += e.costUsd;
    return total;
  }
}
