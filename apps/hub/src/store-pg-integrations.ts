import type { Pool } from 'pg';
import type { AllowedAttachmentMime, WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import type {
  RunnerPairingCodeRecord, RunnerTokenRecord, Sep3415Subscription,
  ShareLinkRecord, WorkspaceGoogleDocsAuthRecord, WorkspaceSettingsRecord,
} from './store-types.js';

export class PostgresIntegrationsStore {
  constructor(
    private readonly pool: Pool,
    private readonly ensureWorkspaces: (workspaces: WorkspaceId[]) => Promise<void>,
  ) {}

  async saveSubscription(sub: Sep3415Subscription): Promise<void> {
    await this.ensureWorkspaces([sub.workspaceId]);
    await this.pool.query(
      `INSERT INTO sep3415_subscriptions (id, workspace_id, council_id, seat_id, token_id, is_admin, event_types, webhook_url, signing_secret, active, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET active = EXCLUDED.active, event_types = EXCLUDED.event_types`,
      [
        sub.id,
        sub.workspaceId,
        sub.councilId,
        sub.seatId,
        sub.tokenId ?? null,
        Boolean(sub.isAdmin),
        sub.eventTypes,
        sub.webhookUrl,
        sub.signingSecret,
        sub.active,
        sub.createdAt,
      ],
    );
  }

  async listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]> {
    const clauses = ['active = TRUE'];
    const params: unknown[] = [];
    if (workspaceId !== undefined) {
      params.push(workspaceId);
      clauses.push(`workspace_id = $${params.length}`);
    }
    if (councilId !== undefined) {
      params.push(councilId);
      clauses.push(`(council_id IS NULL OR council_id = $${params.length})`);
    }
    const res = await this.pool.query(`SELECT * FROM sep3415_subscriptions WHERE ${clauses.join(' AND ')}`, params);
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      councilId: r.council_id,
      seatId: r.seat_id,
      tokenId: r.token_id ?? null,
      isAdmin: Boolean(r.is_admin),
      eventTypes: r.event_types,
      webhookUrl: r.webhook_url,
      signingSecret: r.signing_secret,
      active: r.active,
      createdAt: r.created_at,
    }));
  }

  async deleteSubscription(
    id: string,
    scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean },
  ): Promise<boolean> {
    if (!scope || scope.isGlobalAdmin) {
      const res = await this.pool.query('DELETE FROM sep3415_subscriptions WHERE id = $1', [id]);
      return (res.rowCount ?? 0) > 0;
    }
    const clauses = ['id = $1', 'workspace_id = $2'];
    const params: unknown[] = [id, scope.workspaceId];
    if (scope.councilId !== null) {
      params.push(scope.councilId);
      clauses.push(`council_id = $${params.length}`);
    }
    if (!scope.isOwner) {
      params.push(scope.seatId);
      clauses.push(`seat_id = $${params.length}`);
    }
    const res = await this.pool.query(`DELETE FROM sep3415_subscriptions WHERE ${clauses.join(' AND ')}`, params);
    return (res.rowCount ?? 0) > 0;
  }

  private mapAttachmentRow(r: Record<string, unknown>): StoredAttachmentFile {
    return {
      id: String(r.id),
      councilId: String(r.council_id),
      workspaceId: r.workspace_id as WorkspaceId,
      filename: String(r.filename),
      mimeType: String(r.mime_type) as AllowedAttachmentMime,
      sizeBytes: Number(r.size_bytes),
      sha256: String(r.sha256),
      dataBytes: Buffer.isBuffer(r.data_bytes) ? Buffer.from(r.data_bytes) : Buffer.from(r.data_bytes as Uint8Array),
      ...(typeof r.extracted_text === 'string' ? { extractedText: r.extracted_text } : {}),
      exifStripped: Boolean(r.exif_stripped),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    };
  }

  async getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null> {
    const res = await this.pool.query('SELECT * FROM council_files WHERE council_id = $1 AND id = $2', [councilId, attachmentId]);
    return res.rowCount ? this.mapAttachmentRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]> {
    const res = await this.pool.query('SELECT * FROM council_files WHERE council_id = $1 ORDER BY created_at ASC', [councilId]);
    return res.rows.map((r) => this.mapAttachmentRow(r as Record<string, unknown>));
  }

  private mapRunnerTokenRow(r: Record<string, unknown>): RunnerTokenRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return {
      id: String(r.id), tokenHash: String(r.token_hash), workspaceId: r.workspace_id as WorkspaceId,
      label: String(r.label ?? ''), createdBy: String(r.created_by),
      revokedAt: iso(r.revoked_at), lastSeenAt: iso(r.last_seen_at), createdAt: iso(r.created_at) ?? new Date().toISOString(),
    };
  }
  async saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean> {
    await this.ensureWorkspaces([record.workspaceId]);
    await this.pool.query('DELETE FROM runner_pairing_codes WHERE expires_at <= NOW()');
    const res = await this.pool.query('INSERT INTO runner_pairing_codes (code_hash, workspace_id, created_by, expires_at, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (code_hash) DO NOTHING RETURNING code_hash',
      [record.codeHash, record.workspaceId, record.createdBy, record.expiresAt, record.createdAt]);
    return (res.rowCount ?? 0) > 0;
  }
  async consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null> {
    const res = await this.pool.query('DELETE FROM runner_pairing_codes WHERE code_hash = $1 AND expires_at > NOW() RETURNING code_hash, workspace_id, created_by, expires_at, created_at', [codeHash]);
    if (!res.rowCount) return null;
    const r = res.rows[0] as Record<string, unknown>, iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return { codeHash: String(r.code_hash), workspaceId: r.workspace_id as WorkspaceId, createdBy: String(r.created_by), expiresAt: iso(r.expires_at), createdAt: iso(r.created_at) };
  }
  async saveRunnerToken(record: RunnerTokenRecord): Promise<void> {
    await this.ensureWorkspaces([record.workspaceId]);
    await this.pool.query('INSERT INTO runner_tokens (id, token_hash, workspace_id, label, created_by, revoked_at, last_seen_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [record.id, record.tokenHash, record.workspaceId, record.label, record.createdBy, record.revokedAt, record.lastSeenAt, record.createdAt]);
  }
  async findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null> {
    const res = await this.pool.query('SELECT * FROM runner_tokens WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash]);
    return res.rowCount ? this.mapRunnerTokenRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]> {
    const res = await this.pool.query(
      workspaceId ? 'SELECT * FROM runner_tokens WHERE revoked_at IS NULL AND workspace_id = $1 ORDER BY created_at DESC' : 'SELECT * FROM runner_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC',
      workspaceId ? [workspaceId] : [],
    );
    return res.rows.map((r) => this.mapRunnerTokenRow(r as Record<string, unknown>));
  }
  async touchRunnerTokenLastSeen(id: string): Promise<void> {
    await this.pool.query('UPDATE runner_tokens SET last_seen_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [id]);
  }
  async revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean> {
    const res = await this.pool.query(
      workspaceId ? 'UPDATE runner_tokens SET revoked_at = NOW() WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL' : 'UPDATE runner_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
      workspaceId ? [id, workspaceId] : [id],
    );
    return (res.rowCount ?? 0) > 0;
  }
  async getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null> {
    const res = await this.pool.query(
      'SELECT workspace_id, anthropic_model, openai_model, gemini_model, share_global_leaderboard, updated_by, updated_at FROM workspace_settings WHERE workspace_id = $1',
      [workspaceId],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0] as Record<string, unknown>;
    return {
      workspaceId: r.workspace_id as WorkspaceId,
      anthropicModel: typeof r.anthropic_model === 'string' && r.anthropic_model ? r.anthropic_model : null,
      openaiModel: typeof r.openai_model === 'string' && r.openai_model ? r.openai_model : null,
      geminiModel: typeof r.gemini_model === 'string' && r.gemini_model ? r.gemini_model : null,
      shareGlobalLeaderboard: Boolean(r.share_global_leaderboard),
      updatedBy: String(r.updated_by ?? ''),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }

  async upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void> {
    await this.ensureWorkspaces([record.workspaceId]);
    await this.pool.query(
      `INSERT INTO workspace_settings (workspace_id, anthropic_model, openai_model, gemini_model, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (workspace_id) DO UPDATE SET
         anthropic_model = EXCLUDED.anthropic_model,
         openai_model = EXCLUDED.openai_model,
         gemini_model = EXCLUDED.gemini_model,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [record.workspaceId, record.anthropicModel, record.openaiModel, record.geminiModel, record.updatedBy, record.updatedAt],
    );
  }
  async setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void> {
    await this.ensureWorkspaces([workspaceId]);
    await this.pool.query(
      `INSERT INTO workspace_settings (workspace_id, share_global_leaderboard, updated_by, updated_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (workspace_id) DO UPDATE SET
         share_global_leaderboard = EXCLUDED.share_global_leaderboard,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [workspaceId, enabled, updatedBy, updatedAt],
    );
  }
  async listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]> {
    const res = await this.pool.query('SELECT workspace_id FROM workspace_settings WHERE share_global_leaderboard = TRUE');
    return res.rows.map((r) => String((r as Record<string, unknown>).workspace_id) as WorkspaceId);
  }
  private mapShareLinkRow(r: Record<string, unknown>): ShareLinkRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return {
      id: String(r.id), tokenHash: String(r.token_hash), councilId: String(r.council_id), workspaceId: r.workspace_id as WorkspaceId,
      mode: r.mode === 'dossier' ? 'dossier' : 'executive', createdBy: String(r.created_by),
      expiresAt: iso(r.expires_at) ?? '', revokedAt: iso(r.revoked_at), createdAt: iso(r.created_at) ?? new Date().toISOString(),
    };
  }
  async saveShareLink(record: ShareLinkRecord): Promise<void> {
    await this.pool.query(
      'INSERT INTO share_links (id, token_hash, council_id, workspace_id, mode, created_by, expires_at, revoked_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [record.id, record.tokenHash, record.councilId, record.workspaceId, record.mode, record.createdBy, record.expiresAt, record.revokedAt, record.createdAt],
    );
  }
  async findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null> {
    const res = await this.pool.query('SELECT * FROM share_links WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()', [tokenHash]);
    return res.rowCount ? this.mapShareLinkRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]> {
    const res = await this.pool.query('SELECT * FROM share_links WHERE council_id = $1 AND workspace_id = $2 AND revoked_at IS NULL AND expires_at > NOW() ORDER BY created_at DESC', [councilId, workspaceId]);
    return res.rows.map((r) => this.mapShareLinkRow(r as Record<string, unknown>));
  }
  async revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean> {
    const res = await this.pool.query('UPDATE share_links SET revoked_at = NOW() WHERE id = $1 AND council_id = $2 AND workspace_id = $3 AND revoked_at IS NULL', [id, councilId, workspaceId]);
    return (res.rowCount ?? 0) > 0;
  }
  async getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null> {
    const res = await this.pool.query('SELECT workspace_id, account_email, encrypted_refresh_token, folder_id, connected_by, updated_at FROM workspace_google_docs_auth WHERE workspace_id = $1', [workspaceId]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0] as Record<string, unknown>;
    return { workspaceId: r.workspace_id as WorkspaceId, accountEmail: String(r.account_email ?? ''), encryptedRefreshToken: String(r.encrypted_refresh_token), folderId: typeof r.folder_id === 'string' && r.folder_id.trim() ? r.folder_id.trim() : null, connectedBy: String(r.connected_by ?? ''), updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at) };
  }
  async upsertWorkspaceGoogleDocsAuth(r: WorkspaceGoogleDocsAuthRecord): Promise<void> {
    await this.ensureWorkspaces([r.workspaceId]);
    await this.pool.query(`INSERT INTO workspace_google_docs_auth (workspace_id, account_email, encrypted_refresh_token, folder_id, connected_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id) DO UPDATE SET account_email=EXCLUDED.account_email, encrypted_refresh_token=EXCLUDED.encrypted_refresh_token, folder_id=EXCLUDED.folder_id, connected_by=EXCLUDED.connected_by, updated_at=EXCLUDED.updated_at`, [r.workspaceId, r.accountEmail, r.encryptedRefreshToken, r.folderId, r.connectedBy, r.updatedAt]);
  }
  async deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean> { return ((await this.pool.query('DELETE FROM workspace_google_docs_auth WHERE workspace_id = $1', [workspaceId])).rowCount ?? 0) > 0; }
}
