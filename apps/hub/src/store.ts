import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { type Council, type Project, type ProjectColor, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import { PostgresAuthStore } from './store-pg-auth.js';
import { PostgresCouncilsStore } from './store-pg-councils.js';
import { PostgresIntegrationsStore } from './store-pg-integrations.js';
import { PostgresQuotasAndOpsStore } from './store-pg-quotas.js';
import { PostgresSessionsStore } from './store-pg-sessions.js';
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
  upsertUserQuota(record: UserQuotaRecord): Promise<void>;
  reserveUserCouncilQuota(input: {
    email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number;
  }): Promise<QuotaReserveOutcome>;
  refundUserCouncilQuota(email: string): Promise<void>;
  claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'credit_cap'; limitUsd: number }>;
  settleHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number;
  }): Promise<void>;
  recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void>;
  getGlobalHostedSpendLast24h(): Promise<number>;
}

export class PostgresCouncilStore implements CouncilStore {
  private pool: Pool;
  private readonly councils: PostgresCouncilsStore;
  private readonly auth: PostgresAuthStore;
  private readonly sessions: PostgresSessionsStore;
  private readonly integrations: PostgresIntegrationsStore;
  private readonly quotas: PostgresQuotasAndOpsStore;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
    this.councils = new PostgresCouncilsStore(this.pool);
    this.auth = new PostgresAuthStore(this.pool);
    this.sessions = new PostgresSessionsStore(this.pool, (workspaces) => this.ensureWorkspaces(workspaces));
    this.integrations = new PostgresIntegrationsStore(this.pool, (workspaces) => this.ensureWorkspaces(workspaces));
    this.quotas = new PostgresQuotasAndOpsStore(this.pool);
  }

  async init(): Promise<void> {
    const dir = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(join(dir, '../db/schema.sql'), 'utf-8');
    await this.pool.query(sql);
  }

  async getSchemaVersion(): Promise<string> {
    const res = await this.pool.query(
      'SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1',
    );
    return res.rowCount && res.rows[0]?.version ? String(res.rows[0].version) : 'unknown';
  }

  createCouncilIfAbsent(council: Council, eventType?: string, actorSeatId?: string, attachmentFiles?: StoredAttachmentFile[]): Promise<boolean> { return this.councils.createCouncilIfAbsent(council, eventType, actorSeatId, attachmentFiles); }
  saveCouncil(council: Council, eventType?: string, actorSeatId?: string): Promise<void> { return this.councils.saveCouncil(council, eventType, actorSeatId); }
  saveCouncilIfUnchanged(council: Council, expectedUpdatedAt: string, expectedNextCursor: number, eventType?: string, actorSeatId?: string, consumeTokenId?: string, fileOps?: CouncilFileOps): Promise<boolean> { return this.councils.saveCouncilIfUnchanged(council, expectedUpdatedAt, expectedNextCursor, eventType, actorSeatId, consumeTokenId, fileOps); }
  getCouncil(id: string): Promise<Council | null> { return this.councils.getCouncil(id); }
  listCouncils(workspaceId?: WorkspaceId): Promise<Council[]> { return this.councils.listCouncils(workspaceId); }
  countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number> { return this.councils.countCouncilsCreatedBySince(actorSeatId, sinceIso); }
  listActiveCouncils(): Promise<Council[]> { return this.councils.listActiveCouncils(); }

  private mapProjectRow(r: Record<string, unknown>): Project {
    return {
      id: String(r.id),
      workspaceId: r.workspace_id as WorkspaceId,
      name: String(r.name),
      description: String(r.description ?? ''),
      color: (r.color as ProjectColor) ?? 'stone',
      icon: String(r.icon ?? 'folder'),
      defaultContext: String(r.default_context ?? ''),
      defaultConstraints: Array.isArray(r.default_constraints) ? r.default_constraints.map(String) : [],
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }

  async createProject(project: Project): Promise<void> {
    await this.ensureWorkspaces([project.workspaceId]);
    await this.pool.query(
      `INSERT INTO projects (id, workspace_id, name, description, color, icon, default_context, default_constraints, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [project.id, project.workspaceId, project.name, project.description, project.color, project.icon, project.defaultContext, project.defaultConstraints, project.createdAt, project.updatedAt],
    );
  }

  async updateProject(project: Project, expectedUpdatedAt?: string): Promise<boolean> {
    const params = [project.id, project.name, project.description, project.color, project.icon, project.defaultContext, project.defaultConstraints, project.updatedAt];
    const where = expectedUpdatedAt ? 'WHERE id = $1 AND updated_at = $9' : 'WHERE id = $1';
    if (expectedUpdatedAt) params.push(expectedUpdatedAt);
    const res = await this.pool.query(
      `UPDATE projects SET name=$2, description=$3, color=$4, icon=$5, default_context=$6, default_constraints=$7, updated_at=$8 ${where}`,
      params,
    );
    return (res.rowCount ?? 0) > 0;
  }

  async deleteProject(id: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Delete project FIRST so Postgres FOR KEY SHARE locks serialize against concurrent inserts/updates referencing this project.
      const res = await client.query('DELETE FROM projects WHERE id = $1', [id]);
      if ((res.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `UPDATE councils
         SET project_id = NULL,
             updated_at = NOW(),
             state_json = jsonb_set(
               jsonb_set(
                 jsonb_set(state_json, '{projectId}', 'null'::jsonb, true),
                 '{updatedAt}', to_jsonb(to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), true
               ),
               '{nextCursor}', to_jsonb(COALESCE((state_json->>'nextCursor')::int, 1) + 1), true
             )
         WHERE project_id = $1 OR state_json->>'projectId' = $1`,
        [id],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getProject(id: string): Promise<Project | null> {
    const res = await this.pool.query('SELECT * FROM projects WHERE id = $1', [id]);
    if (res.rowCount === 0) return null;
    return this.mapProjectRow(res.rows[0] as Record<string, unknown>);
  }

  async listProjects(workspaceId?: WorkspaceId): Promise<Project[]> {
    const res = workspaceId
      ? await this.pool.query('SELECT * FROM projects WHERE workspace_id = $1 ORDER BY updated_at DESC', [workspaceId])
      : await this.pool.query('SELECT * FROM projects ORDER BY updated_at DESC');
    return res.rows.map((r) => this.mapProjectRow(r as Record<string, unknown>));
  }

  saveToken(record: SeatTokenRecord): Promise<void> { return this.sessions.saveToken(record); }
  findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null> { return this.sessions.findTokenByHash(tokenHash); }
  findTokenById(id: string): Promise<SeatTokenRecord | null> { return this.sessions.findTokenById(id); }
  getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness> { return this.sessions.getChairTokenReadiness(workspaceId, seatId, opts); }
  revokeToken(id: string): Promise<void> { return this.sessions.revokeToken(id); }
  revokeTokensByAssignment(assignmentId: string): Promise<void> { return this.sessions.revokeTokensByAssignment(assignmentId); }
  saveOAuthClient(client: OAuthClientRecord): Promise<void> { return this.sessions.saveOAuthClient(client); }
  findOAuthClient(clientId: string): Promise<OAuthClientRecord | null> { return this.sessions.findOAuthClient(clientId); }
  saveOAuthCode(code: OAuthCodeRecord): Promise<void> { return this.sessions.saveOAuthCode(code); }
  consumeOAuthCode(code: string, expected?: { clientId: string; redirectUri: string; codeChallenge: string }): Promise<OAuthCodeRecord | null> { return this.sessions.consumeOAuthCode(code, expected); }
  saveUserSession(session: UserSessionRecord): Promise<void> { return this.sessions.saveUserSession(session); }
  findUserSession(id: string): Promise<UserSessionRecord | null> { return this.sessions.findUserSession(id); }
  deleteUserSession(id: string): Promise<void> { return this.sessions.deleteUserSession(id); }
  addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void> { return this.sessions.addWorkspaceToActiveSession(sessionId, workspaceId); }
  deleteUserSessionsByEmail(email: string): Promise<string[]> { return this.sessions.deleteUserSessionsByEmail(email); }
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

  saveSubscription(sub: Sep3415Subscription): Promise<void> { return this.integrations.saveSubscription(sub); }
  listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]> { return this.integrations.listSubscriptions(councilId, workspaceId); }
  deleteSubscription(id: string, scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean }): Promise<boolean> { return this.integrations.deleteSubscription(id, scope); }
  getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null> { return this.integrations.getAttachmentFile(councilId, attachmentId); }
  listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]> { return this.integrations.listAttachmentFiles(councilId); }
  saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean> { return this.integrations.saveRunnerPairingCode(record); }
  consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null> { return this.integrations.consumeRunnerPairingCode(codeHash); }
  saveRunnerToken(record: RunnerTokenRecord): Promise<void> { return this.integrations.saveRunnerToken(record); }
  findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null> { return this.integrations.findRunnerTokenByHash(tokenHash); }
  listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]> { return this.integrations.listRunnerTokens(workspaceId); }
  touchRunnerTokenLastSeen(id: string): Promise<void> { return this.integrations.touchRunnerTokenLastSeen(id); }
  revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean> { return this.integrations.revokeRunnerToken(id, workspaceId); }
  getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null> { return this.integrations.getWorkspaceSettings(workspaceId); }
  upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void> { return this.integrations.upsertWorkspaceSettings(record); }
  setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void> { return this.integrations.setWorkspaceGlobalLeaderboard(workspaceId, enabled, updatedBy, updatedAt); }
  listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]> { return this.integrations.listGlobalLeaderboardWorkspaces(); }
  saveShareLink(record: ShareLinkRecord): Promise<void> { return this.integrations.saveShareLink(record); }
  findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null> { return this.integrations.findActiveShareLinkByHash(tokenHash); }
  listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]> { return this.integrations.listActiveShareLinks(councilId, workspaceId); }
  revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean> { return this.integrations.revokeShareLink(id, councilId, workspaceId); }
  getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null> { return this.integrations.getWorkspaceGoogleDocsAuth(workspaceId); }
  upsertWorkspaceGoogleDocsAuth(r: WorkspaceGoogleDocsAuthRecord): Promise<void> { return this.integrations.upsertWorkspaceGoogleDocsAuth(r); }
  deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean> { return this.integrations.deleteWorkspaceGoogleDocsAuth(workspaceId); }
  listWorkspaces(): Promise<WorkspaceRecord[]> { return this.quotas.listWorkspaces(); }
  ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void> { return this.quotas.ensureWorkspaces(workspaces); }
  createWorkspaceIfAbsent(workspace: WorkspaceRecord, grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] }): Promise<boolean> { return this.quotas.createWorkspaceIfAbsent(workspace, grantToOwner); }
  deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'> { return this.quotas.deleteEmptyWorkspace(id); }
  getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null> { return this.quotas.getWorkspaceDriveFolderId(workspaceId); }
  getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null> { return this.quotas.getWorkspaceGoogleAccount(workspaceId); }
  createEmailIntakeJobIfAbsent(j: EmailIntakeJobRecord): Promise<boolean> { return this.quotas.createEmailIntakeJobIfAbsent(j); }
  attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void> { return this.quotas.attachCouncilToEmailIntakeJob(jobId, councilId); }
  deleteUnattachedEmailIntakeJob(jobId: string): Promise<void> { return this.quotas.deleteUnattachedEmailIntakeJob(jobId); }
  claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null> { return this.quotas.claimEmailIntakeJobForCouncil(councilId); }
  markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error: string | null = null): Promise<void> { return this.quotas.markEmailIntakeJobStatus(jobId, status, error); }
  savePushSubscription(r: PushSubscriptionRecord): Promise<boolean> { return this.quotas.savePushSubscription(r); }
  deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean> { return this.quotas.deletePushSubscription(endpoint, userEmail); }
  listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]> { return this.quotas.listPushSubscriptionsForWorkspace(workspaceId); }
  getUserQuota(email: string): Promise<UserQuotaRecord | null> { return this.quotas.getUserQuota(email); }
  getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null> { return this.quotas.getUserQuotaByWorkspace(workspaceId); }
  upsertUserQuota(r: UserQuotaRecord): Promise<void> { return this.quotas.upsertUserQuota(r); }
  reserveUserCouncilQuota(input: { email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number }): Promise<QuotaReserveOutcome> { return this.quotas.reserveUserCouncilQuota(input); }
  refundUserCouncilQuota(email: string): Promise<void> { return this.quotas.refundUserCouncilQuota(email); }
  claimHostedSpendReservation(input: { reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'credit_cap'; limitUsd: number }> { return this.quotas.claimHostedSpendReservation(input); }
  settleHostedSpendReservation(input: { reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number }): Promise<void> { return this.quotas.settleHostedSpendReservation(input); }
  recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void> { return this.quotas.recordHostedSpend(input); }
  getGlobalHostedSpendLast24h(): Promise<number> { return this.quotas.getGlobalHostedSpendLast24h(); }
}
