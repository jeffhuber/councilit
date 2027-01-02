import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { formatWorkspaceLabel, ProtocolError, type Council, type Project, type ProjectColor, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import { hydrateCouncil } from './store-memory-councils.js';
import { PostgresAuthStore, runPgTransaction } from './store-pg-auth.js';
import { PostgresIntegrationsStore } from './store-pg-integrations.js';
import { PostgresSessionsStore } from './store-pg-sessions.js';
import {
  type BetaInviteRecord, type ChairTokenProbeOptions, type ChairTokenReadiness, type CouncilFileOps,
  type EmailIntakeJobRecord, type EmailIntakeJobStatus, type HubBootstrapStateRecord, type MagicLinkTokenRecord,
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
  private readonly auth: PostgresAuthStore;
  private readonly sessions: PostgresSessionsStore;
  private readonly integrations: PostgresIntegrationsStore;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
    this.auth = new PostgresAuthStore(this.pool);
    this.sessions = new PostgresSessionsStore(this.pool, (workspaces) => this.ensureWorkspaces(workspaces));
    this.integrations = new PostgresIntegrationsStore(this.pool, (workspaces) => this.ensureWorkspaces(workspaces));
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

  private async upsertSeatRuns(client: { query: Pool['query'] }, council: Council): Promise<void> {
    for (const m of Object.values(council.seatMetrics)) {
      await client.query(
        `INSERT INTO seat_runs (
          id, council_id, workspace_id, category, seat_id, vendor, model_id, wake_mode,
          latency_ms, cost_usd, cost_acus, timed_out, citations_checked, citations_passed,
          p0_raised, p0_accepted, p1_raised, p1_accepted, solo_catches, blind_winner, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW())
        ON CONFLICT (id) DO UPDATE SET
          vendor = EXCLUDED.vendor, model_id = EXCLUDED.model_id,
          latency_ms = EXCLUDED.latency_ms, cost_usd = EXCLUDED.cost_usd, cost_acus = EXCLUDED.cost_acus,
          timed_out = EXCLUDED.timed_out, citations_checked = EXCLUDED.citations_checked,
          citations_passed = EXCLUDED.citations_passed, p0_raised = EXCLUDED.p0_raised,
          p0_accepted = EXCLUDED.p0_accepted, p1_raised = EXCLUDED.p1_raised, p1_accepted = EXCLUDED.p1_accepted,
          solo_catches = EXCLUDED.solo_catches, blind_winner = EXCLUDED.blind_winner, updated_at = NOW()`,
        [
          `${council.id}:${m.seatId}`, council.id, council.workspaceId, m.category, m.seatId, m.vendor, m.modelId, m.wakeMode,
          m.latencyMs, m.costUsd, m.costAcus, m.timedOut, m.citationsChecked, m.citationsPassed,
          m.p0Raised, m.p0Accepted, m.p1Raised, m.p1Accepted, m.soloCatches, m.blindWinner,
        ],
      );
    }
  }

  async createCouncilIfAbsent(
    council: Council,
    eventType = 'council.created',
    actorSeatId = 'owner',
    attachmentFiles: StoredAttachmentFile[] = [],
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [council.workspaceId, formatWorkspaceLabel(council.workspaceId)],
      );
      const ins = await client.query(
        `INSERT INTO councils (id, workspace_id, project_id, title, category, data_class, mode, status, archived, brief_revision, chair_seat_id, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          council.id, council.workspaceId, council.projectId ?? null, council.title, council.category, council.dataClass, council.mode,
          council.status, Boolean(council.archived), council.briefRevision, council.chairSeatId, JSON.stringify(council), council.createdAt, council.updatedAt,
        ],
      );
      if (ins.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      for (const file of attachmentFiles) {
        await client.query(
          `INSERT INTO council_files (id, council_id, workspace_id, filename, mime_type, size_bytes, sha256, data_bytes, extracted_text, exif_stripped, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [file.id, file.councilId, file.workspaceId, file.filename, file.mimeType, file.sizeBytes, file.sha256, file.dataBytes, file.extractedText ?? null, file.exifStripped, file.createdAt],
        );
      }
      await client.query(
        'INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json) VALUES ($1,$2,$3,$4)',
        [council.id, eventType, actorSeatId, JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision })],
      );
      await this.upsertSeatRuns(client, council);
      await this.upsertSeatEvaluations(client, council);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async upsertSeatEvaluations(client: { query: Pool['query'] }, council: Council): Promise<void> {
    const evals = Array.isArray(council.evaluations) ? council.evaluations : [];
    const keepIds = evals.map((e) => e.id);
    if (keepIds.length === 0) {
      await client.query('DELETE FROM seat_evaluations WHERE council_id = $1', [council.id]);
      return;
    }
    await client.query('DELETE FROM seat_evaluations WHERE council_id = $1 AND NOT (id = ANY($2::text[]))', [
      council.id,
      keepIds,
    ]);
    for (const ev of evals) {
      await client.query(
        `INSERT INTO seat_evaluations (
          id, council_id, seat_id, vendor, model_id, category, evaluator_type,
          judge_model_id, blind_winner, scores_json, notes, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET
          judge_model_id = EXCLUDED.judge_model_id,
          blind_winner = EXCLUDED.blind_winner,
          scores_json = EXCLUDED.scores_json,
          notes = EXCLUDED.notes
        WHERE seat_evaluations.council_id = EXCLUDED.council_id`,
        [
          ev.id,
          council.id,
          ev.seatId,
          ev.vendor,
          ev.modelId,
          ev.category,
          ev.evaluatorType,
          ev.judgeModelId ?? null,
          ev.blindWinner,
          ev.scores ? JSON.stringify(ev.scores) : null,
          ev.notes ?? null,
          ev.createdAt,
        ],
      );
    }
  }

  async saveCouncil(council: Council, eventType = 'council.updated', actorSeatId = 'system'): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO councils (id, workspace_id, project_id, title, category, data_class, mode, status, archived, brief_revision, chair_seat_id, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
           project_id = EXCLUDED.project_id,
           title = EXCLUDED.title,
           status = EXCLUDED.status,
           archived = EXCLUDED.archived,
           brief_revision = EXCLUDED.brief_revision,
           chair_seat_id = EXCLUDED.chair_seat_id,
           state_json = EXCLUDED.state_json,
           updated_at = EXCLUDED.updated_at`,
        [
          council.id,
          council.workspaceId,
          council.projectId ?? null,
          council.title,
          council.category,
          council.dataClass,
          council.mode,
          council.status,
          Boolean(council.archived),
          council.briefRevision,
          council.chairSeatId,
          JSON.stringify(council),
          council.createdAt,
          council.updatedAt,
        ],
      );

      await client.query(
        `INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json)
         VALUES ($1, $2, $3, $4)`,
        [
          council.id,
          eventType,
          actorSeatId,
          JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision }),
        ],
      );

      await this.upsertSeatRuns(client, council);
      await this.upsertSeatEvaluations(client, council);

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async saveCouncilIfUnchanged(
    council: Council,
    expectedUpdatedAt: string,
    expectedNextCursor: number,
    eventType = 'council.updated',
    actorSeatId = 'system',
    consumeTokenId?: string,
    fileOps?: CouncilFileOps,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (consumeTokenId) {
        const tok = await client.query(
          'UPDATE seat_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) RETURNING id',
          [consumeTokenId],
        );
        if ((tok.rowCount ?? 0) === 0) {
          await client.query('ROLLBACK');
          throw new ProtocolError('TOKEN_ALREADY_USED', 'Ephemeral turn token has already been consumed or expired.');
        }
      }
      const upd = await client.query(
        `UPDATE councils
         SET project_id = $2, title = $3, status = $4, archived = $5, brief_revision = $6, chair_seat_id = $7, state_json = $8, updated_at = $9
         WHERE id = $1 AND state_json->>'updatedAt' = $10 AND (state_json->>'nextCursor')::int = $11`,
        [
          council.id,
          council.projectId ?? null,
          council.title,
          council.status,
          Boolean(council.archived),
          council.briefRevision,
          council.chairSeatId,
          JSON.stringify(council),
          council.updatedAt,
          expectedUpdatedAt,
          expectedNextCursor,
        ],
      );
      if ((upd.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        'INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json) VALUES ($1, $2, $3, $4)',
        [
          council.id,
          eventType,
          actorSeatId,
          JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision }),
        ],
      );
      await this.upsertSeatRuns(client, council);
      await this.upsertSeatEvaluations(client, council);
      if (fileOps?.deletedIds?.length) {
        await client.query('DELETE FROM council_files WHERE council_id = $1 AND id = ANY($2::text[])', [
          council.id,
          fileOps.deletedIds,
        ]);
      }
      for (const file of fileOps?.added ?? []) {
        if (file.councilId !== council.id || file.workspaceId !== council.workspaceId) {
          throw new ProtocolError('INVALID_ATTACHMENT', `Attachment '${file.id}' does not match council ${council.id}/${council.workspaceId}.`);
        }
        await client.query(
          `INSERT INTO council_files (id, council_id, workspace_id, filename, mime_type, size_bytes, sha256, data_bytes, extracted_text, exif_stripped, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            file.id, file.councilId, file.workspaceId, file.filename, file.mimeType, file.sizeBytes,
            file.sha256, file.dataBytes, file.extractedText ?? null, file.exifStripped, file.createdAt,
          ],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getCouncil(id: string): Promise<Council | null> {
    const res = await this.pool.query('SELECT project_id, archived, state_json FROM councils WHERE id = $1', [id]);
    if (res.rowCount === 0) return null;
    const council = hydrateCouncil(res.rows[0].state_json as Council);
    council.projectId = (res.rows[0].project_id as string | null) ?? null;
    council.archived = Boolean(res.rows[0].archived);
    council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
    return council;
  }

  async listCouncils(workspaceId?: WorkspaceId): Promise<Council[]> {
    const res = workspaceId
      ? await this.pool.query('SELECT project_id, archived, state_json FROM councils WHERE workspace_id = $1 ORDER BY updated_at DESC', [
          workspaceId,
        ])
      : await this.pool.query('SELECT project_id, archived, state_json FROM councils ORDER BY updated_at DESC');
    return res.rows.map((r) => {
      const council = hydrateCouncil(r.state_json as Council);
      council.projectId = (r.project_id as string | null) ?? null;
      council.archived = Boolean(r.archived);
      council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
      return council;
    });
  }

  async countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number> {
    const res = await this.pool.query(
      "SELECT COUNT(*)::int AS n FROM event_log WHERE event_type = 'council.created' AND actor_seat_id = $1 AND created_at >= $2",
      [actorSeatId, sinceIso],
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  async listActiveCouncils(): Promise<Council[]> {
    const res = await this.pool.query(
      `SELECT project_id, archived, state_json FROM councils
       WHERE status NOT IN ('accepted', 'killed')
         AND COALESCE((state_json->>'paused')::boolean, false) = false
         AND (
           status IN ('round1_blind', 'synthesizing', 'critiquing', 'revising')
           OR EXISTS (
             SELECT 1
             FROM jsonb_array_elements(COALESCE(state_json->'assignments', '[]'::jsonb)) AS a
             WHERE a->>'status' = 'active'
           )
         )`,
    );
    return res.rows.map((r) => {
      const council = hydrateCouncil(r.state_json as Council);
      council.projectId = (r.project_id as string | null) ?? null;
      council.archived = Boolean(r.archived);
      council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
      return council;
    });
  }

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
  private runAccessTx<T>(fn: (client: { query: Pool['query'] }) => Promise<T>): Promise<T> {
    return runPgTransaction(this.pool, fn);
  }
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
  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const res = await this.pool.query("SELECT id, display_name FROM workspaces ORDER BY (id = 'personal') DESC, id ASC");
    return res.rows.map((r) => ({ id: String(r.id) as WorkspaceId, displayName: String(r.display_name || formatWorkspaceLabel(String(r.id))) }));
  }
  async ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void> {
    for (const item of workspaces) {
      const id = typeof item === 'string' ? item : item.id;
      const displayName = typeof item === 'string' ? formatWorkspaceLabel(id) : (item.displayName.trim() || formatWorkspaceLabel(id));
      await this.pool.query('INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, displayName]);
    }
  }
  async createWorkspaceIfAbsent(
    workspace: WorkspaceRecord,
    grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): Promise<boolean> {
    const displayName = workspace.displayName.trim() || formatWorkspaceLabel(workspace.id);
    return this.runAccessTx(async (c) => {
      await c.query('LOCK TABLE user_workspace_access IN SHARE ROW EXCLUSIVE MODE');
      const inUse = await c.query('SELECT 1 FROM user_workspace_access WHERE $1 = ANY(allowed_workspaces) LIMIT 1', [workspace.id]);
      if ((inUse.rowCount ?? 0) > 0) return false;
      let ownerGrant: { norm: string; ownerName: string; nextWs: WorkspaceId[] } | null = null;
      if (grantToOwner) {
        const norm = grantToOwner.email.trim().toLowerCase();
        const cur = await c.query('SELECT display_name, allowed_workspaces, is_admin FROM user_workspace_access WHERE email = $1 FOR UPDATE', [norm]);
        if (cur.rowCount && (!cur.rows[0].is_admin || ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []).length === 0)) {
          throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
        }
        const baseWs: WorkspaceId[] = cur.rowCount ? ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []) : grantToOwner.fallbackWorkspaces;
        if (baseWs.length === 0) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
        ownerGrant = {
          norm,
          ownerName: cur.rowCount ? String(cur.rows[0].display_name ?? '') : grantToOwner.displayName,
          nextWs: baseWs.includes(workspace.id) ? [...baseWs] : [...baseWs, workspace.id],
        };
      }
      const res = await c.query(
        'INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id',
        [workspace.id, displayName],
      );
      if ((res.rowCount ?? 0) === 0) return false;
      if (ownerGrant) {
        await c.query(
          `INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at)
           VALUES ($1,$2,$3,ARRAY[]::TEXT[],TRUE,NOW(),NOW())
           ON CONFLICT (email) DO UPDATE SET allowed_workspaces = EXCLUDED.allowed_workspaces, finalize_workspaces = ARRAY[]::TEXT[], updated_at = NOW()`,
          [ownerGrant.norm, ownerGrant.ownerName, ownerGrant.nextWs],
        );
      }
      return true;
    });
  }
  async deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'> {
    if (id === 'personal') return 'not_empty';
    return this.runAccessTx(async (c) => {
      await c.query('LOCK TABLE user_workspace_access, user_sessions, oauth_codes, seat_tokens IN SHARE ROW EXCLUSIVE MODE');
      const exists = await c.query('SELECT drive_folder_id, google_account, standing_context FROM workspaces WHERE id = $1 FOR UPDATE', [id]);
      if ((exists.rowCount ?? 0) === 0) return 'not_found';
      const wsRow = exists.rows[0] as { drive_folder_id?: unknown; google_account?: unknown; standing_context?: unknown };
      if (
        (typeof wsRow.drive_folder_id === 'string' && wsRow.drive_folder_id.trim()) ||
        (typeof wsRow.google_account === 'string' && wsRow.google_account.trim()) ||
        (typeof wsRow.standing_context === 'string' && wsRow.standing_context.trim())
      ) {
        return 'not_empty';
      }
      const checks = [
        c.query('SELECT 1 FROM councils WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM projects WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM council_files WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM seat_runs WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM seat_tokens WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM oauth_codes WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM sep3415_subscriptions WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM runner_pairing_codes WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM runner_tokens WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM workspace_settings WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM share_links WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM workspace_google_docs_auth WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM email_intake_jobs WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM push_subscriptions WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM user_quotas WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM hosted_spend_events WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM user_workspace_access WHERE $1 = ANY(allowed_workspaces) LIMIT 1', [id]),
        c.query('SELECT 1 FROM user_sessions WHERE $1 = ANY(allowed_workspaces) LIMIT 1', [id]),
      ];
      for (const r of await Promise.all(checks)) {
        if ((r.rowCount ?? 0) > 0) return 'not_empty';
      }
      const del = await c.query('DELETE FROM workspaces WHERE id = $1', [id]);
      return (del.rowCount ?? 0) > 0 ? 'deleted' : 'not_found';
    });
  }
  async getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null> {
    const res = await this.pool.query('SELECT drive_folder_id FROM workspaces WHERE id = $1', [workspaceId]);
    const v = res.rowCount ? res.rows[0]?.drive_folder_id : null; return typeof v === 'string' && v.trim() ? v.trim() : null;
  }
  async getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null> {
    const res = await this.pool.query('SELECT google_account FROM workspaces WHERE id = $1', [workspaceId]);
    const v = res.rowCount ? res.rows[0]?.google_account : null; return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
  }
  private mapEmailIntakeRow(r: Record<string, unknown>): EmailIntakeJobRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return { id: String(r.id), providerMessageId: String(r.provider_message_id), councilId: typeof r.council_id === 'string' ? r.council_id : null, workspaceId: r.workspace_id as WorkspaceId, senderEmail: String(r.sender_email), recipientAlias: String(r.recipient_alias), replySubject: String(r.reply_subject), inReplyTo: typeof r.in_reply_to === 'string' ? r.in_reply_to : null, status: r.status as EmailIntakeJobStatus, error: typeof r.error === 'string' ? r.error : null, createdAt: iso(r.created_at) ?? new Date().toISOString(), sentAt: iso(r.sent_at) };
  }
  async createEmailIntakeJobIfAbsent(j: EmailIntakeJobRecord): Promise<boolean> {
    await this.ensureWorkspaces([j.workspaceId]);
    const res = await this.pool.query('INSERT INTO email_intake_jobs (id, provider_message_id, council_id, workspace_id, sender_email, recipient_alias, reply_subject, in_reply_to, status, error, created_at, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (provider_message_id) DO NOTHING RETURNING id', [j.id, j.providerMessageId, j.councilId, j.workspaceId, j.senderEmail, j.recipientAlias, j.replySubject, j.inReplyTo, j.status, j.error, j.createdAt, j.sentAt]);
    return (res.rowCount ?? 0) > 0;
  }
  async attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void> { await this.pool.query('UPDATE email_intake_jobs SET council_id = $2 WHERE id = $1', [jobId, councilId]); }
  async deleteUnattachedEmailIntakeJob(jobId: string): Promise<void> { await this.pool.query('DELETE FROM email_intake_jobs WHERE id = $1 AND council_id IS NULL', [jobId]); }
  async claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null> {
    const res = await this.pool.query(`UPDATE email_intake_jobs SET status = 'sending' WHERE council_id = $1 AND status = 'queued' RETURNING *`, [councilId]);
    return res.rowCount ? this.mapEmailIntakeRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error: string | null = null): Promise<void> {
    await this.pool.query(`UPDATE email_intake_jobs SET status = $2, error = $3, sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE sent_at END WHERE id = $1`, [jobId, status, error]);
  }
  async savePushSubscription(r: PushSubscriptionRecord): Promise<boolean> {
    await this.ensureWorkspaces([r.workspaceId]);
    const res = await this.pool.query(`INSERT INTO push_subscriptions (id, user_email, workspace_id, endpoint, p256dh, auth_secret, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (endpoint) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, p256dh = EXCLUDED.p256dh, auth_secret = EXCLUDED.auth_secret WHERE LOWER(push_subscriptions.user_email) = LOWER(EXCLUDED.user_email) RETURNING id`, [r.id, r.userEmail.trim().toLowerCase(), r.workspaceId, r.endpoint, r.p256dh, r.authSecret, r.createdAt]);
    return (res.rowCount ?? 0) > 0;
  }
  async deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean> {
    const res = userEmail ? await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND LOWER(user_email) = LOWER($2)', [endpoint, userEmail.trim()]) : await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    return (res.rowCount ?? 0) > 0;
  }
  async listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]> {
    const res = await this.pool.query('SELECT id, user_email, workspace_id, endpoint, p256dh, auth_secret, created_at FROM push_subscriptions WHERE workspace_id = $1 ORDER BY created_at DESC', [workspaceId]);
    return res.rows.map((r) => ({ id: String(r.id), userEmail: String(r.user_email), workspaceId: r.workspace_id as WorkspaceId, endpoint: String(r.endpoint), p256dh: String(r.p256dh), authSecret: String(r.auth_secret), createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at) }));
  }
  private mapQuotaRow(r: Record<string, unknown>): UserQuotaRecord {
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return {
      email: String(r.email), workspaceId: typeof r.workspace_id === 'string' && r.workspace_id ? (r.workspace_id as WorkspaceId) : null,
      inviteId: typeof r.invite_id === 'string' && r.invite_id ? r.invite_id : null,
      maxCouncils: Number(r.max_councils), creditCapUsd: Number(r.credit_cap_usd), perCouncilCapUsd: Number(r.per_council_cap_usd),
      councilsUsed: Number(r.councils_used), spendUsd: Number(r.spend_usd), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
  }
  async getUserQuota(email: string): Promise<UserQuotaRecord | null> {
    const res = await this.pool.query('SELECT * FROM user_quotas WHERE email = $1', [email.trim().toLowerCase()]);
    return res.rowCount ? this.mapQuotaRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null> {
    const res = await this.pool.query('SELECT * FROM user_quotas WHERE workspace_id = $1 LIMIT 1', [workspaceId]);
    return res.rowCount ? this.mapQuotaRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async upsertUserQuota(r: UserQuotaRecord): Promise<void> {
    const norm = r.email.trim().toLowerCase();
    if (r.workspaceId) await this.ensureWorkspaces([r.workspaceId]);
    await this.pool.query(
      `INSERT INTO user_quotas (email, workspace_id, invite_id, max_councils, credit_cap_usd, per_council_cap_usd, councils_used, spend_usd, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (email) DO UPDATE SET workspace_id=EXCLUDED.workspace_id, invite_id=EXCLUDED.invite_id, max_councils=EXCLUDED.max_councils, credit_cap_usd=EXCLUDED.credit_cap_usd, per_council_cap_usd=EXCLUDED.per_council_cap_usd, councils_used=EXCLUDED.councils_used, spend_usd=EXCLUDED.spend_usd, updated_at=EXCLUDED.updated_at`,
      [norm, r.workspaceId, r.inviteId, r.maxCouncils, r.creditCapUsd, r.perCouncilCapUsd, r.councilsUsed, r.spendUsd, r.createdAt, r.updatedAt],
    );
  }
  async reserveUserCouncilQuota(input: {
    email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number;
  }): Promise<QuotaReserveOutcome> {
    const norm = input.email.trim().toLowerCase();
    return this.runAccessTx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`quota:${norm}`]);
      const qRes = await c.query('SELECT * FROM user_quotas WHERE email = $1 FOR UPDATE', [norm]);
      if (!qRes.rowCount) return { ok: true, quota: null, reserved: false };
      const q = this.mapQuotaRow(qRes.rows[0] as Record<string, unknown>);
      if (q.councilsUsed >= q.maxCouncils) return { ok: false, code: 'quota_councils_exhausted', quota: q };
      if (input.isPaidCloud && q.spendUsd >= q.creditCapUsd) return { ok: false, code: 'quota_credit_exhausted', quota: q };
      const activeRes = await c.query(
        `SELECT COUNT(*)::int AS n FROM councils WHERE workspace_id = $1 AND status IN ('briefed','round1_blind','synthesizing','critiquing','revising') AND COALESCE((state_json->>'paused')::boolean, FALSE) = FALSE`,
        [input.workspaceId],
      );
      if (Number(activeRes.rows[0]?.n ?? 0) >= input.maxActiveCouncils) return { ok: false, code: 'rate_limited_concurrent', quota: q };
      const hrRes = await c.query(
        `SELECT COUNT(*)::int AS n FROM event_log WHERE event_type = 'council.created' AND actor_seat_id IN ($1, $2) AND created_at >= NOW() - INTERVAL '1 hour'`,
        [norm, `email:${norm}`],
      );
      if (Number(hrRes.rows[0]?.n ?? 0) >= input.maxPerHour) return { ok: false, code: 'rate_limited_hourly', quota: q };
      const upd = await c.query('UPDATE user_quotas SET councils_used = councils_used + 1, updated_at = NOW() WHERE email = $1 RETURNING *', [norm]);
      return { ok: true, quota: this.mapQuotaRow(upd.rows[0] as Record<string, unknown>), reserved: true };
    });
  }
  async refundUserCouncilQuota(email: string): Promise<void> {
    await this.pool.query('UPDATE user_quotas SET councils_used = GREATEST(0, councils_used - 1), updated_at = NOW() WHERE email = $1', [email.trim().toLowerCase()]);
  }
  async claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'credit_cap'; limitUsd: number }> {
    const safeReserve = Number.isFinite(input.reserveUsd) && input.reserveUsd > 0 ? input.reserveUsd : 0;
    return this.runAccessTx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('hosted_spend_global'))");
      const gRes = await c.query(
        `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE created_at >= NOW() - INTERVAL '24 hours'`,
      );
      if (Number(gRes.rows[0]?.total ?? 0) + safeReserve > input.dailyCapUsd) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
      const qRes = await c.query('SELECT credit_cap_usd, spend_usd FROM user_quotas WHERE workspace_id = $1 FOR UPDATE', [input.workspaceId]);
      if (qRes.rowCount) {
        const wsRes = await c.query(
          `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE workspace_id = $1 AND status = 'reserved' AND created_at >= NOW() - INTERVAL '24 hours'`,
          [input.workspaceId],
        );
        const cap = Number(qRes.rows[0].credit_cap_usd), spent = Number(qRes.rows[0].spend_usd);
        if (spent + Number(wsRes.rows[0]?.total ?? 0) + safeReserve > cap) return { ok: false, code: 'credit_cap', limitUsd: cap };
      }
      const ins = await c.query(
        `INSERT INTO hosted_spend_events (id, workspace_id, council_id, cost_usd, status, created_at) VALUES ($1,$2,$3,$4,'reserved',NOW()) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [input.reservationId, input.workspaceId, input.councilId, safeReserve],
      );
      return (ins.rowCount ?? 0) > 0 ? { ok: true } : { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
    });
  }
  async settleHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number;
  }): Promise<void> {
    const cost = Number.isFinite(input.actualCostUsd) && input.actualCostUsd > 0 ? input.actualCostUsd : 0;
    await this.runAccessTx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('hosted_spend_global'))");
      if (cost <= 0) {
        await c.query(`DELETE FROM hosted_spend_events WHERE id = $1 AND status = 'reserved'`, [input.reservationId]);
        return;
      }
      const prev = await c.query('SELECT status FROM hosted_spend_events WHERE id = $1 FOR UPDATE', [input.reservationId]);
      if (prev.rowCount && prev.rows[0].status === 'settled') return;
      await c.query(
        `INSERT INTO hosted_spend_events (id, workspace_id, council_id, cost_usd, status, created_at) VALUES ($1,$2,$3,$4,'settled',NOW())
         ON CONFLICT (id) DO UPDATE SET cost_usd = EXCLUDED.cost_usd, status = 'settled', created_at = NOW() WHERE hosted_spend_events.status = 'reserved'`,
        [input.reservationId, input.workspaceId, input.councilId, cost],
      );
      await c.query('UPDATE user_quotas SET spend_usd = spend_usd + $1, updated_at = NOW() WHERE workspace_id = $2', [cost, input.workspaceId]);
    });
  }
  async recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void> {
    await this.settleHostedSpendReservation({ reservationId: `sp_${randomUUID().slice(0, 12)}`, ...input, actualCostUsd: input.costUsd });
  }
  async getGlobalHostedSpendLast24h(): Promise<number> {
    const res = await this.pool.query(
      `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE created_at >= NOW() - INTERVAL '24 hours'`,
    );
    return Number(res.rows[0]?.total ?? 0);
  }
}
