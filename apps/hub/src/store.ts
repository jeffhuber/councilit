import { type Council, type Project, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import {
  type BetaInviteRecord, type ChairTokenProbeOptions, type ChairTokenReadiness, type CouncilFileOps,
  type EmailIntakeJobRecord, type HubBootstrapStateRecord, type MagicLinkTokenRecord,
  type OAuthClientRecord, type OAuthCodeRecord, type ProvisionUserInput, type PushSubscriptionRecord,
  type QuotaReserveOutcome, type RunnerPairingCodeRecord, type RunnerTokenRecord, type SeatTokenRecord,
  type Sep3415Subscription, type ShareLinkRecord, type UserAccessOpts, type UserAccessRecord, type UserQuotaRecord,
  type UserSessionRecord, type WorkspaceGoogleDocsAuthRecord, type WorkspaceRecord, type WorkspaceSettingsRecord,
} from './store-types.js';

export {
  CURRENT_SCHEMA_VERSION, applyProjectDefaults,
  type BetaInviteRecord, type ChairTokenProbeOptions, type ChairTokenReadiness, type CookieSessionAuthMethod,
  type CouncilFileOps, type EmailIntakeJobRecord, type EmailIntakeJobStatus, type HubBootstrapStateRecord,
  type MagicLinkTokenRecord, type OAuthClientRecord, type OAuthCodeRecord, type ProvisionUserInput,
  type PushSubscriptionRecord, type QuotaReserveOutcome, type RunnerPairingCodeRecord, type RunnerTokenRecord,
  type SeatTokenRecord, type Sep3415Subscription, type ShareLinkRecord, type UserAccessOpts, type UserAccessRecord,
  type UserQuotaRecord, type UserSessionRecord, type WorkspaceGoogleDocsAuthRecord, type WorkspaceRecord,
  type WorkspaceSettingsRecord,
} from './store-types.js';

export { MemoryCouncilStore } from './store-memory.js';
export { PostgresCouncilStore } from './store-postgres.js';

export interface CouncilStore {
  init(): Promise<void>;
  getSchemaVersion(): Promise<string>;
  listWorkspaces(): Promise<WorkspaceRecord[]>;
  ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void>;
  createWorkspaceIfAbsent(
    workspace: WorkspaceRecord,
    grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): Promise<boolean>;
  deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'>;
  createCouncilIfAbsent(
    council: Council,
    eventType?: string,
    actorSeatId?: string,
    attachmentFiles?: StoredAttachmentFile[],
  ): Promise<boolean>;
  saveCouncil(council: Council, eventType?: string, actorSeatId?: string): Promise<void>;
  saveCouncilIfUnchanged(
    council: Council,
    expectedUpdatedAt: string,
    expectedNextCursor: number,
    eventType?: string,
    actorSeatId?: string,
    consumeTokenId?: string,
    fileOps?: CouncilFileOps,
  ): Promise<boolean>;
  getCouncil(id: string): Promise<Council | null>;
  listCouncils(workspaceId?: WorkspaceId): Promise<Council[]>;
  listActiveCouncils(): Promise<Council[]>;
  countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number>;
  createProject(project: Project): Promise<void>;
  updateProject(project: Project, expectedUpdatedAt?: string): Promise<boolean>;
  deleteProject(id: string): Promise<boolean>;
  getProject(id: string): Promise<Project | null>;
  listProjects(workspaceId?: WorkspaceId): Promise<Project[]>;
  saveToken(record: SeatTokenRecord): Promise<void>;
  findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null>;
  findTokenById(id: string): Promise<SeatTokenRecord | null>;
  getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness>;
  revokeToken(id: string): Promise<void>;
  revokeTokensByAssignment(assignmentId: string): Promise<void>;
  saveOAuthClient(client: OAuthClientRecord): Promise<void>;
  findOAuthClient(clientId: string): Promise<OAuthClientRecord | null>;
  saveOAuthCode(code: OAuthCodeRecord): Promise<void>;
  consumeOAuthCode(
    code: string,
    expected?: { clientId: string; redirectUri: string; codeChallenge: string },
  ): Promise<OAuthCodeRecord | null>;
  saveUserSession(session: UserSessionRecord): Promise<void>;
  addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void>;
  findUserSession(id: string): Promise<UserSessionRecord | null>;
  deleteUserSession(id: string): Promise<void>;
  deleteUserSessionsByEmail(email: string): Promise<string[]>;
  listUserAccess(): Promise<UserAccessRecord[]>;
  countUserAccess(): Promise<number>;
  getUserAccess(email: string): Promise<UserAccessRecord | null>;
  upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]>;
  deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }>;
  getBootstrapState(): Promise<HubBootstrapStateRecord | null>;
  completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null>;
  saveMagicLinkToken(record: MagicLinkTokenRecord): Promise<void>;
  consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null>;
  createBetaInvite(record: BetaInviteRecord): Promise<void>;
  listBetaInvites(): Promise<BetaInviteRecord[]>;
  revokeBetaInvite(id: string): Promise<boolean>;
  findActiveBetaInviteByCodeHash(codeHash: string): Promise<BetaInviteRecord | null>;
  provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null>;
  saveSubscription(sub: Sep3415Subscription): Promise<void>;
  listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]>;
  deleteSubscription(
    id: string,
    scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean },
  ): Promise<boolean>;
  getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null>;
  listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]>;
  saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean>;
  consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null>;
  saveRunnerToken(record: RunnerTokenRecord): Promise<void>;
  findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null>;
  listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]>;
  touchRunnerTokenLastSeen(id: string): Promise<void>;
  revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean>;
  getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null>;
  upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void>;
  setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void>;
  listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]>;
  saveShareLink(record: ShareLinkRecord): Promise<void>;
  findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null>;
  listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]>;
  revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean>;
  getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null>;
  upsertWorkspaceGoogleDocsAuth(record: WorkspaceGoogleDocsAuthRecord): Promise<void>;
  deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean>;
  getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null>;
  getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null>;
  createEmailIntakeJobIfAbsent(job: EmailIntakeJobRecord): Promise<boolean>;
  attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void>;
  deleteUnattachedEmailIntakeJob(jobId: string): Promise<void>;
  claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null>;
  markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error?: string | null): Promise<void>;
  savePushSubscription(record: PushSubscriptionRecord): Promise<boolean>;
  deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean>;
  listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]>;
  getUserQuota(email: string): Promise<UserQuotaRecord | null>;
  getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null>;
  listUserQuotas(): Promise<UserQuotaRecord[]>;
  upsertUserQuota(record: UserQuotaRecord): Promise<void>;
  reserveUserCouncilQuota(input: {
    email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number;
  }): Promise<QuotaReserveOutcome>;
  refundUserCouncilQuota(email: string): Promise<void>;
  claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number; workspaceDailyCapUsd?: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'workspace_daily_cap' | 'credit_cap'; limitUsd: number }>;
  settleHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number;
  }): Promise<void>;
  recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void>;
  getGlobalHostedSpendLast24h(): Promise<number>;
}
