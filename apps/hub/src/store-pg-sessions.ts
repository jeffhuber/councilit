import type { Pool } from 'pg';
import type { WorkspaceId } from '@councilit/shared';
import { runPgTransaction } from './store-pg-auth.js';
import {
  classifyChairTokens,
  type ChairTokenProbeOptions, type ChairTokenReadiness, type OAuthClientRecord,
  type OAuthCodeRecord, type SeatTokenRecord, type UserSessionRecord,
} from './store-types.js';

export class PostgresSessionsStore {
  constructor(
    private readonly pool: Pool,
    private readonly ensureWorkspaces: (workspaces: WorkspaceId[]) => Promise<void>,
  ) {}

  private mapSeatTokenRow(r: Record<string, unknown>): SeatTokenRecord {
    return {
      id: r.id as string,
      tokenHash: r.token_hash as string,
      workspaceId: r.workspace_id as WorkspaceId,
      councilId: r.council_id as string | null,
      seatId: r.seat_id as string,
      vendor: r.vendor as string,
      modelId: r.model_id as string,
      scopes: r.scopes as string[],
      assignmentId: (r.assignment_id as string | null | undefined) ?? null,
      expiresAt: r.expires_at ? (r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at)) : null,
      revokedAt: r.revoked_at as string | null,
      createdAt: r.created_at as string,
    };
  }

  async saveToken(record: SeatTokenRecord): Promise<void> {
    await this.ensureWorkspaces([record.workspaceId]);
    const sql = `INSERT INTO seat_tokens (id, token_hash, workspace_id, council_id, seat_id, vendor, model_id, scopes, assignment_id, expires_at, revoked_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`;
    const params = [
      record.id,
      record.tokenHash,
      record.workspaceId,
      record.councilId,
      record.seatId,
      record.vendor,
      record.modelId,
      record.scopes,
      record.assignmentId ?? null,
      record.expiresAt ?? null,
      record.revokedAt,
      record.createdAt,
    ];
    if (!record.assignmentId) { await this.pool.query(sql, params); return; }
    await runPgTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [record.assignmentId]);
      await client.query('UPDATE seat_tokens SET revoked_at = NOW() WHERE assignment_id = $1 AND revoked_at IS NULL', [record.assignmentId]);
      await client.query(sql, params);
    });
  }

  async findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null> {
    const res = await this.pool.query(
      'SELECT * FROM seat_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())',
      [tokenHash],
    );
    return res.rowCount === 0 ? null : this.mapSeatTokenRow(res.rows[0] as Record<string, unknown>);
  }

  async findTokenById(id: string): Promise<SeatTokenRecord | null> {
    const res = await this.pool.query(
      'SELECT * FROM seat_tokens WHERE id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())',
      [id],
    );
    return res.rowCount === 0 ? null : this.mapSeatTokenRow(res.rows[0] as Record<string, unknown>);
  }

  async getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness> {
    const res = await this.pool.query(
      `SELECT council_id, scopes, vendor FROM seat_tokens
       WHERE workspace_id = $1 AND seat_id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`,
      [workspaceId, seatId],
    );
    return classifyChairTokens(
      res.rows.map((r) => ({
        councilId: (r.council_id as string | null) ?? null,
        scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
        vendor: String(r.vendor ?? 'custom'),
      })),
      opts,
    );
  }

  async revokeToken(id: string): Promise<void> {
    await this.pool.query('UPDATE seat_tokens SET revoked_at = NOW() WHERE id = $1', [id]);
  }

  async revokeTokensByAssignment(assignmentId: string): Promise<void> {
    await this.pool.query('UPDATE seat_tokens SET revoked_at = NOW() WHERE assignment_id = $1 AND revoked_at IS NULL', [assignmentId]);
  }

  async saveOAuthClient(client: OAuthClientRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       VALUES ($1, $2, $3)
       ON CONFLICT (client_id) DO UPDATE SET
         client_name = EXCLUDED.client_name,
         redirect_uris = EXCLUDED.redirect_uris`,
      [client.clientId, client.clientName, client.redirectUris],
    );
  }

  async findOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    const res = await this.pool.query('SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = $1', [
      clientId,
    ]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      clientId: r.client_id,
      clientName: r.client_name,
      redirectUris: r.redirect_uris,
    };
  }

  async saveOAuthCode(code: OAuthCodeRecord): Promise<void> {
    await this.ensureWorkspaces([code.workspaceId]);
    await this.pool.query('DELETE FROM oauth_codes WHERE expires_at <= NOW()');
    await this.pool.query(
      `INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, subject_seat_id, vendor, workspace_id, scopes, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        code.code,
        code.clientId,
        code.redirectUri,
        code.codeChallenge,
        code.seatId,
        code.vendor,
        code.workspaceId,
        code.scopes,
        code.expiresAt,
      ],
    );
  }

  async consumeOAuthCode(
    code: string,
    expected?: { clientId: string; redirectUri: string; codeChallenge: string },
  ): Promise<OAuthCodeRecord | null> {
    const res = expected
      ? await this.pool.query(
          `DELETE FROM oauth_codes
           WHERE code = $1
             AND client_id = $2
             AND redirect_uri = $3
             AND code_challenge <> ''
             AND code_challenge = $4
             AND expires_at > NOW()
           RETURNING code, client_id, redirect_uri, code_challenge, subject_seat_id, vendor, workspace_id, scopes, expires_at`,
          [code, expected.clientId, expected.redirectUri, expected.codeChallenge],
        )
      : await this.pool.query(
          `DELETE FROM oauth_codes
           WHERE code = $1 AND expires_at > NOW()
           RETURNING code, client_id, redirect_uri, code_challenge, subject_seat_id, vendor, workspace_id, scopes, expires_at`,
          [code],
        );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      code: r.code,
      clientId: r.client_id,
      redirectUri: r.redirect_uri,
      codeChallenge: r.code_challenge,
      seatId: r.subject_seat_id,
      vendor: r.vendor ?? 'custom',
      workspaceId: r.workspace_id as WorkspaceId,
      scopes: r.scopes,
      expiresAt: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
    };
  }

  async saveUserSession(session: UserSessionRecord): Promise<void> {
    await this.pool.query('DELETE FROM user_sessions WHERE expires_at <= NOW()');
    await this.pool.query(
      `INSERT INTO user_sessions (id, email, name, picture, allowed_workspaces, is_admin, auth_method, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email,
         name = EXCLUDED.name,
         picture = EXCLUDED.picture,
         allowed_workspaces = EXCLUDED.allowed_workspaces,
         is_admin = EXCLUDED.is_admin,
         auth_method = EXCLUDED.auth_method,
         expires_at = EXCLUDED.expires_at,
         created_at = EXCLUDED.created_at`,
      [
        session.id,
        session.email,
        session.name,
        session.picture,
        session.allowedWorkspaces,
        session.isAdmin,
        session.authMethod ?? 'google',
        session.expiresAt,
        session.createdAt,
      ],
    );
  }

  async findUserSession(id: string): Promise<UserSessionRecord | null> {
    const res = await this.pool.query(
      `SELECT id, email, name, picture, allowed_workspaces, is_admin, auth_method, expires_at, created_at
       FROM user_sessions
       WHERE id = $1 AND expires_at > NOW()`,
      [id],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      picture: r.picture ?? null,
      allowedWorkspaces: r.allowed_workspaces as WorkspaceId[],
      isAdmin: Boolean(r.is_admin),
      authMethod: r.auth_method === 'magic_link' || r.auth_method === 'bootstrap' ? r.auth_method : 'google',
      expiresAt: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    };
  }

  async deleteUserSession(id: string): Promise<void> {
    await this.pool.query('DELETE FROM user_sessions WHERE id = $1', [id]);
  }

  async addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void> {
    await this.pool.query(
      `UPDATE user_sessions
       SET allowed_workspaces = array_append(allowed_workspaces, $2)
       WHERE id = $1 AND expires_at > NOW() AND NOT ($2 = ANY(allowed_workspaces))`,
      [sessionId, workspaceId],
    );
  }

  async deleteUserSessionsByEmail(email: string): Promise<string[]> {
    const res = await this.pool.query('DELETE FROM user_sessions WHERE LOWER(email) = $1 RETURNING id', [email.trim().toLowerCase()]);
    return res.rows.map((r) => String(r.id));
  }
}
