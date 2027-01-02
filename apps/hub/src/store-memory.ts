import { formatWorkspaceLabel, type Council, type Project, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import type { CouncilStore } from './store.js';
import { MemoryAuthStore } from './store-memory-auth.js';
import { MemoryCouncilRecordsStore } from './store-memory-councils.js';
import { MemoryExtrasStore } from './store-memory-extras.js';
import {
  CURRENT_SCHEMA_VERSION,
  type BetaInviteRecord, type ChairTokenProbeOptions, type ChairTokenReadiness, type CouncilFileOps,
  type EmailIntakeJobRecord, type HubBootstrapStateRecord, type MagicLinkTokenRecord,
  type OAuthClientRecord, type OAuthCodeRecord, type ProvisionUserInput, type PushSubscriptionRecord,
  type QuotaReserveOutcome, type RunnerPairingCodeRecord, type RunnerTokenRecord, type SeatTokenRecord,
  type Sep3415Subscription, type ShareLinkRecord, type UserAccessOpts, type UserAccessRecord, type UserQuotaRecord,
  type UserSessionRecord, type WorkspaceGoogleDocsAuthRecord, type WorkspaceRecord, type WorkspaceSettingsRecord,
} from './store-types.js';

export class MemoryCouncilStore implements CouncilStore {
  private workspaces = new Map<WorkspaceId, string>([['personal', 'Personal']]);
  private readonly records = new MemoryCouncilRecordsStore({
    ensureWorkspace: (id) => {
      if (!this.workspaces.has(id)) this.workspaces.set(id, formatWorkspaceLabel(id));
    },
  });
  private readonly extras = new MemoryExtrasStore({
    countActiveRunningCouncils: (workspaceId) => this.records.countActiveRunningCouncils(workspaceId),
    countRecentCouncilCreations: (normEmail, sinceMs) => this.records.countRecentCouncilCreations(normEmail, sinceMs),
  });
  private readonly auth = new MemoryAuthStore({
    hasWorkspaceInUse: (id) => this.hasWorkspaceInUse(id),
    setWorkspace: (id, displayName) => { this.workspaces.set(id, displayName); },
    hasUserQuota: (email) => this.extras.hasUserQuota(email),
    setUserQuota: (record) => { this.extras.setUserQuota(record); },
  });

  async init(): Promise<void> {}
  async getSchemaVersion(): Promise<string> {
    return CURRENT_SCHEMA_VERSION;
  }
  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    return [...this.workspaces.entries()]
      .sort(([a], [b]) => (a === 'personal' ? -1 : b === 'personal' ? 1 : a.localeCompare(b)))
      .map(([id, displayName]) => ({ id, displayName }));
  }
  async ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void> {
    for (const item of workspaces) {
      const id = typeof item === 'string' ? item : item.id;
      const displayName = typeof item === 'string' ? formatWorkspaceLabel(id) : (item.displayName.trim() || formatWorkspaceLabel(id));
      if (!this.workspaces.has(id)) this.workspaces.set(id, displayName);
    }
  }
  private hasWorkspaceInUse(id: WorkspaceId): boolean {
    return this.workspaces.has(id) || this.extras.hasWorkspaceInUse(id) || this.records.hasWorkspaceRecords(id) || this.auth.hasUserAccessForWorkspace(id);
  }
  async createWorkspaceIfAbsent(
    workspace: WorkspaceRecord,
    grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): Promise<boolean> {
    if (this.hasWorkspaceInUse(workspace.id)) return false;
    if (grantToOwner) {
      this.auth.grantWorkspaceToOwner(workspace, grantToOwner);
      return true;
    }
    this.workspaces.set(workspace.id, workspace.displayName.trim() || formatWorkspaceLabel(workspace.id));
    return true;
  }
  async deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'> {
    if (id === 'personal') return 'not_empty';
    if (!this.workspaces.has(id)) return 'not_found';
    if (this.extras.hasWorkspaceData(id) || this.records.hasWorkspaceRecords(id) || this.auth.hasWorkspaceReference(id)) return 'not_empty';
    this.workspaces.delete(id);
    return 'deleted';
  }

  createCouncilIfAbsent(council: Council, eventType?: string, actorSeatId?: string, attachmentFiles?: StoredAttachmentFile[]): Promise<boolean> { return this.records.createCouncilIfAbsent(council, eventType, actorSeatId, attachmentFiles); }
  saveCouncil(council: Council): Promise<void> { return this.records.saveCouncil(council); }
  saveCouncilIfUnchanged(council: Council, expectedUpdatedAt: string, expectedNextCursor: number, eventType?: string, actorSeatId?: string, consumeTokenId?: string, fileOps?: CouncilFileOps): Promise<boolean> { return this.records.saveCouncilIfUnchanged(council, expectedUpdatedAt, expectedNextCursor, eventType, actorSeatId, consumeTokenId, fileOps); }
  getCouncil(id: string): Promise<Council | null> { return this.records.getCouncil(id); }
  listCouncils(workspaceId?: WorkspaceId): Promise<Council[]> { return this.records.listCouncils(workspaceId); }
  countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number> { return this.records.countCouncilsCreatedBySince(actorSeatId, sinceIso); }
  listActiveCouncils(): Promise<Council[]> { return this.records.listActiveCouncils(); }
  createProject(project: Project): Promise<void> { return this.records.createProject(project); }
  updateProject(project: Project, expectedUpdatedAt?: string): Promise<boolean> { return this.records.updateProject(project, expectedUpdatedAt); }
  deleteProject(id: string): Promise<boolean> { return this.records.deleteProject(id); }
  getProject(id: string): Promise<Project | null> { return this.records.getProject(id); }
  listProjects(workspaceId?: WorkspaceId): Promise<Project[]> { return this.records.listProjects(workspaceId); }
  saveToken(record: SeatTokenRecord): Promise<void> { return this.records.saveToken(record); }
  findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null> { return this.records.findTokenByHash(tokenHash); }
  findTokenById(id: string): Promise<SeatTokenRecord | null> { return this.records.findTokenById(id); }
  getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness> { return this.records.getChairTokenReadiness(workspaceId, seatId, opts); }
  revokeToken(id: string): Promise<void> { return this.records.revokeToken(id); }
  revokeTokensByAssignment(assignmentId: string): Promise<void> { return this.records.revokeTokensByAssignment(assignmentId); }

  saveOAuthClient(client: OAuthClientRecord): Promise<void> { return this.auth.saveOAuthClient(client); }
  findOAuthClient(clientId: string): Promise<OAuthClientRecord | null> { return this.auth.findOAuthClient(clientId); }
  saveOAuthCode(code: OAuthCodeRecord): Promise<void> { return this.auth.saveOAuthCode(code); }
  consumeOAuthCode(code: string, expected?: { clientId: string; redirectUri: string; codeChallenge: string }): Promise<OAuthCodeRecord | null> { return this.auth.consumeOAuthCode(code, expected); }
  saveUserSession(session: UserSessionRecord): Promise<void> { return this.auth.saveUserSession(session); }
  findUserSession(id: string): Promise<UserSessionRecord | null> { return this.auth.findUserSession(id); }
  deleteUserSession(id: string): Promise<void> { return this.auth.deleteUserSession(id); }
  addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void> { return this.auth.addWorkspaceToActiveSession(sessionId, workspaceId); }
  deleteUserSessionsByEmail(email: string): Promise<string[]> { return this.auth.deleteUserSessionsByEmail(email); }
  listUserAccess(): Promise<UserAccessRecord[]> { return this.auth.listUserAccess(); }
  countUserAccess(): Promise<number> { return this.auth.countUserAccess(); }
  getUserAccess(email: string): Promise<UserAccessRecord | null> { return this.auth.getUserAccess(email); }
  upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]> { return this.auth.upsertUserAccess(record, opts); }
  deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }> { return this.auth.deleteUserAccess(email, opts); }
  getBootstrapState(): Promise<HubBootstrapStateRecord | null> { return this.auth.getBootstrapState(); }
  completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null> { return this.auth.completeBootstrapOnce(input); }
  saveMagicLinkToken(record: MagicLinkTokenRecord): Promise<void> { return this.auth.saveMagicLinkToken(record); }
  consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null> { return this.auth.consumeMagicLinkToken(tokenHash); }
  createBetaInvite(record: BetaInviteRecord): Promise<void> { return this.auth.createBetaInvite(record); }
  listBetaInvites(): Promise<BetaInviteRecord[]> { return this.auth.listBetaInvites(); }
  revokeBetaInvite(id: string): Promise<boolean> { return this.auth.revokeBetaInvite(id); }
  findActiveBetaInviteByCodeHash(codeHash: string): Promise<BetaInviteRecord | null> { return this.auth.findActiveBetaInviteByCodeHash(codeHash); }
  provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null> { return this.auth.provisionInvitedOrOpenUser(input); }

  saveSubscription(sub: Sep3415Subscription): Promise<void> { return this.extras.saveSubscription(sub); }
  listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]> { return this.extras.listSubscriptions(councilId, workspaceId); }
  deleteSubscription(id: string, scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean }): Promise<boolean> { return this.extras.deleteSubscription(id, scope); }

  getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null> { return this.records.getAttachmentFile(councilId, attachmentId); }
  listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]> { return this.records.listAttachmentFiles(councilId); }

  saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean> { return this.extras.saveRunnerPairingCode(record); }
  consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null> { return this.extras.consumeRunnerPairingCode(codeHash); }
  saveRunnerToken(record: RunnerTokenRecord): Promise<void> { return this.extras.saveRunnerToken(record); }
  findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null> { return this.extras.findRunnerTokenByHash(tokenHash); }
  listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]> { return this.extras.listRunnerTokens(workspaceId); }
  touchRunnerTokenLastSeen(id: string): Promise<void> { return this.extras.touchRunnerTokenLastSeen(id); }
  revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean> { return this.extras.revokeRunnerToken(id, workspaceId); }
  getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null> { return this.extras.getWorkspaceSettings(workspaceId); }
  upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void> { return this.extras.upsertWorkspaceSettings(record); }
  setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void> { return this.extras.setWorkspaceGlobalLeaderboard(workspaceId, enabled, updatedBy, updatedAt); }
  listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]> { return this.extras.listGlobalLeaderboardWorkspaces(); }
  saveShareLink(record: ShareLinkRecord): Promise<void> { return this.extras.saveShareLink(record); }
  findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null> { return this.extras.findActiveShareLinkByHash(tokenHash); }
  listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]> { return this.extras.listActiveShareLinks(councilId, workspaceId); }
  revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean> { return this.extras.revokeShareLink(id, councilId, workspaceId); }
  getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null> { return this.extras.getWorkspaceGoogleDocsAuth(workspaceId); }
  upsertWorkspaceGoogleDocsAuth(record: WorkspaceGoogleDocsAuthRecord): Promise<void> { return this.extras.upsertWorkspaceGoogleDocsAuth(record); }
  deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean> { return this.extras.deleteWorkspaceGoogleDocsAuth(workspaceId); }
  getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null> { return this.extras.getWorkspaceDriveFolderId(workspaceId); }
  getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null> { return this.extras.getWorkspaceGoogleAccount(workspaceId); }
  setWorkspaceGoogleAccount(workspaceId: WorkspaceId, email: string | null): void { this.extras.setWorkspaceGoogleAccount(workspaceId, email); }
  createEmailIntakeJobIfAbsent(job: EmailIntakeJobRecord): Promise<boolean> { return this.extras.createEmailIntakeJobIfAbsent(job); }
  attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void> { return this.extras.attachCouncilToEmailIntakeJob(jobId, councilId); }
  deleteUnattachedEmailIntakeJob(jobId: string): Promise<void> { return this.extras.deleteUnattachedEmailIntakeJob(jobId); }
  claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null> { return this.extras.claimEmailIntakeJobForCouncil(councilId); }
  markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error: string | null = null): Promise<void> { return this.extras.markEmailIntakeJobStatus(jobId, status, error); }
  savePushSubscription(r: PushSubscriptionRecord): Promise<boolean> { return this.extras.savePushSubscription(r); }
  deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean> { return this.extras.deletePushSubscription(endpoint, userEmail); }
  listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]> { return this.extras.listPushSubscriptionsForWorkspace(workspaceId); }
  getUserQuota(email: string): Promise<UserQuotaRecord | null> { return this.extras.getUserQuota(email); }
  getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null> { return this.extras.getUserQuotaByWorkspace(workspaceId); }
  listUserQuotas(): Promise<UserQuotaRecord[]> { return this.extras.listUserQuotas(); }
  upsertUserQuota(record: UserQuotaRecord): Promise<void> { return this.extras.upsertUserQuota(record); }
  reserveUserCouncilQuota(input: { email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number }): Promise<QuotaReserveOutcome> { return this.extras.reserveUserCouncilQuota(input); }
  refundUserCouncilQuota(email: string): Promise<void> { return this.extras.refundUserCouncilQuota(email); }
  claimHostedSpendReservation(input: { reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number; workspaceDailyCapUsd?: number }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'workspace_daily_cap' | 'credit_cap'; limitUsd: number }> { return this.extras.claimHostedSpendReservation(input); }
  settleHostedSpendReservation(input: { reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number }): Promise<void> { return this.extras.settleHostedSpendReservation(input); }
  recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void> { return this.extras.recordHostedSpend(input); }
  getGlobalHostedSpendLast24h(): Promise<number> { return this.extras.getGlobalHostedSpendLast24h(); }
}
