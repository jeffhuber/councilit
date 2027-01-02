import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { ProtocolError, type WorkspaceId } from '@councilit/shared';
import {
  normalizeFinalizeSubset,
  type BetaInviteRecord, type HubBootstrapStateRecord, type MagicLinkTokenRecord,
  type ProvisionUserInput, type UserAccessOpts, type UserAccessRecord,
} from './store-types.js';

export type PgQueryClient = { query: Pool['query'] };

export async function runPgTransaction<T>(pool: Pool, fn: (client: PgQueryClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export class PostgresAuthStore {
  constructor(private readonly pool: Pool) {}

  private mapUserAccessRow(r: Record<string, unknown>): UserAccessRecord {
    const allowedWorkspaces = Array.isArray(r.allowed_workspaces) ? (r.allowed_workspaces as WorkspaceId[]) : [];
    const isAdmin = Boolean(r.is_admin);
    const rawFinalize = Array.isArray(r.finalize_workspaces) ? (r.finalize_workspaces as WorkspaceId[]) : [];
    return {
      email: String(r.email), displayName: String(r.display_name ?? ''),
      allowedWorkspaces,
      finalizeWorkspaces: normalizeFinalizeSubset(rawFinalize, allowedWorkspaces),
      isAdmin,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }

  async listUserAccess(): Promise<UserAccessRecord[]> {
    const res = await this.pool.query('SELECT email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at FROM user_workspace_access ORDER BY email ASC');
    return res.rows.map((r) => this.mapUserAccessRow(r as Record<string, unknown>));
  }

  async countUserAccess(): Promise<number> {
    return Number((await this.pool.query('SELECT COUNT(*)::int AS cnt FROM user_workspace_access')).rows[0]?.cnt ?? 0);
  }

  async getUserAccess(email: string): Promise<UserAccessRecord | null> {
    const res = await this.pool.query('SELECT email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at FROM user_workspace_access WHERE email = $1', [email.trim().toLowerCase()]);
    return res.rowCount ? this.mapUserAccessRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]> {
    const norm = record.email.trim().toLowerCase();
    return runPgTransaction(this.pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [norm]);
      const cur = await c.query('SELECT allowed_workspaces, finalize_workspaces, is_admin FROM user_workspace_access WHERE email = $1 FOR UPDATE', [norm]);
      const prevWs: WorkspaceId[] = cur.rowCount ? ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []) : (opts?.envFallbackWorkspaces ?? []);
      const prevAdmin = cur.rowCount ? Boolean(cur.rows[0].is_admin) : Boolean(opts?.envFallbackIsAdmin);
      const prevFinalize = cur.rowCount
        ? normalizeFinalizeSubset((cur.rows[0].finalize_workspaces as WorkspaceId[]) ?? [], prevWs)
        : normalizeFinalizeSubset(opts?.envFallbackFinalizeWorkspaces, prevWs);
      if (opts?.actorAllowedWorkspaces && prevWs.some((w) => !opts.actorAllowedWorkspaces!.includes(w))) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
      const nextFinalize = normalizeFinalizeSubset(record.finalizeWorkspaces, record.allowedWorkspaces);
      await c.query(
        `INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, allowed_workspaces = EXCLUDED.allowed_workspaces, finalize_workspaces = EXCLUDED.finalize_workspaces, is_admin = EXCLUDED.is_admin, updated_at = EXCLUDED.updated_at`,
        [norm, record.displayName, record.allowedWorkspaces, nextFinalize, record.isAdmin, record.createdAt, record.updatedAt],
      );
      const narrowed = Boolean(
        opts?.revokeSessions ||
        prevWs.some((w) => !record.allowedWorkspaces.includes(w)) ||
        prevFinalize.some((w) => !nextFinalize.includes(w)) ||
        (prevAdmin && !record.isAdmin),
      );
      return narrowed ? (await c.query('DELETE FROM user_sessions WHERE LOWER(email) = $1 RETURNING id', [norm])).rows.map((r) => String(r.id)) : [];
    });
  }

  async deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }> {
    const norm = email.trim().toLowerCase();
    return runPgTransaction(this.pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [norm]);
      const cur = await c.query('SELECT allowed_workspaces FROM user_workspace_access WHERE email = $1 FOR UPDATE', [norm]);
      if (cur.rowCount && opts?.actorAllowedWorkspaces && ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []).some((w) => !opts.actorAllowedWorkspaces!.includes(w))) {
        throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
      }
      const deleted = ((await c.query('DELETE FROM user_workspace_access WHERE email = $1', [norm])).rowCount ?? 0) > 0;
      const revokedSessionIds = deleted && opts?.revokeSessions ? (await c.query('DELETE FROM user_sessions WHERE LOWER(email) = $1 RETURNING id', [norm])).rows.map((r) => String(r.id)) : [];
      return { deleted, revokedSessionIds };
    });
  }

  private mapBootRow(r: Record<string, unknown>): HubBootstrapStateRecord {
    return { ownerEmail: String(r.owner_email), ownerName: String(r.owner_name ?? ''), bootstrappedAt: r.bootstrapped_at instanceof Date ? r.bootstrapped_at.toISOString() : String(r.bootstrapped_at) };
  }

  async getBootstrapState(): Promise<HubBootstrapStateRecord | null> {
    const res = await this.pool.query('SELECT owner_email, owner_name, bootstrapped_at FROM hub_bootstrap_state WHERE id = 1');
    return res.rowCount ? this.mapBootRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null> {
    const email = input.ownerEmail.trim().toLowerCase(), name = input.ownerName.trim();
    return runPgTransaction(this.pool, async (c) => {
      await c.query('LOCK TABLE user_workspace_access IN SHARE ROW EXCLUSIVE MODE');
      const ins = await c.query(`INSERT INTO hub_bootstrap_state (id, owner_email, owner_name) SELECT 1, $1, $2 WHERE NOT EXISTS (SELECT 1 FROM user_workspace_access) ON CONFLICT (id) DO NOTHING RETURNING owner_email, owner_name, bootstrapped_at`, [email, name]);
      if ((ins.rowCount ?? 0) === 0) return null;
      await c.query(`INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at) VALUES ($1,$2,$3,ARRAY[]::TEXT[],TRUE,NOW(),NOW()) ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, allowed_workspaces = EXCLUDED.allowed_workspaces, finalize_workspaces = ARRAY[]::TEXT[], is_admin = TRUE, updated_at = NOW()`, [email, name, ['personal']]);
      return this.mapBootRow(ins.rows[0] as Record<string, unknown>);
    });
  }

  async saveMagicLinkToken(r: MagicLinkTokenRecord): Promise<void> {
    await this.pool.query('DELETE FROM magic_link_tokens WHERE expires_at <= NOW()');
    await this.pool.query(
      'INSERT INTO magic_link_tokens (token_hash, email, purpose, invite_code_hash, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [r.tokenHash, r.email, r.purpose, r.inviteCodeHash ?? null, r.expiresAt, r.createdAt],
    );
  }

  async consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null> {
    const res = await this.pool.query(
      'DELETE FROM magic_link_tokens WHERE token_hash = $1 AND expires_at > NOW() RETURNING token_hash, email, purpose, invite_code_hash, expires_at, created_at',
      [tokenHash],
    );
    if (!res.rowCount) return null;
    const r = res.rows[0] as Record<string, unknown>, iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return {
      tokenHash: String(r.token_hash), email: String(r.email), purpose: 'login',
      inviteCodeHash: typeof r.invite_code_hash === 'string' && r.invite_code_hash ? r.invite_code_hash : null,
      expiresAt: iso(r.expires_at), createdAt: iso(r.created_at),
    };
  }

  private mapBetaInviteRow(r: Record<string, unknown>): BetaInviteRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return {
      id: String(r.id), codeHash: String(r.code_hash), label: String(r.label ?? ''),
      maxUses: Number(r.max_uses ?? 1), usedCount: Number(r.used_count ?? 0),
      maxCouncils: Number(r.max_councils ?? 20), creditCapUsd: Number(r.credit_cap_usd ?? 20),
      perCouncilCapUsd: Number(r.per_council_cap_usd ?? 2), createdBy: String(r.created_by ?? ''),
      expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at), createdAt: iso(r.created_at) ?? new Date().toISOString(),
    };
  }

  async createBetaInvite(r: BetaInviteRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO beta_invites (id, code_hash, label, max_uses, used_count, max_councils, credit_cap_usd, per_council_cap_usd, created_by, expires_at, revoked_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [r.id, r.codeHash, r.label, r.maxUses, r.usedCount, r.maxCouncils, r.creditCapUsd, r.perCouncilCapUsd, r.createdBy, r.expiresAt, r.revokedAt, r.createdAt],
    );
  }

  async listBetaInvites(): Promise<BetaInviteRecord[]> {
    const res = await this.pool.query('SELECT * FROM beta_invites ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapBetaInviteRow(r as Record<string, unknown>));
  }

  async revokeBetaInvite(id: string): Promise<boolean> {
    const res = await this.pool.query('UPDATE beta_invites SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async findActiveBetaInviteByCodeHash(codeHash: string): Promise<BetaInviteRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM beta_invites WHERE code_hash = $1 AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
      [codeHash],
    );
    return res.rowCount ? this.mapBetaInviteRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null> {
    const norm = input.email.trim().toLowerCase();
    if (!norm) return null;
    return runPgTransaction(this.pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [norm]);
      const cur = await c.query(
        'SELECT email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at FROM user_workspace_access WHERE email = $1 FOR UPDATE',
        [norm],
      );
      if (cur.rowCount) {
        const rec = this.mapUserAccessRow(cur.rows[0] as Record<string, unknown>);
        return rec.allowedWorkspaces.length > 0 ? rec : null;
      }
      const prevQuota = await c.query('SELECT 1 FROM user_quotas WHERE email = $1 LIMIT 1', [norm]);
      if ((prevQuota.rowCount ?? 0) > 0) return null;
      let inviteId: string | null = null;
      let quotaCfg = input.defaultQuota;
      if (input.inviteCodeHash) {
        const invRes = await c.query(
          `UPDATE beta_invites SET used_count = used_count + 1
           WHERE code_hash = $1 AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > NOW())
           RETURNING id, max_councils, credit_cap_usd, per_council_cap_usd`,
          [input.inviteCodeHash],
        );
        if ((invRes.rowCount ?? 0) > 0) {
          const row = invRes.rows[0] as Record<string, unknown>;
          inviteId = String(row.id);
          quotaCfg = { maxCouncils: Number(row.max_councils), creditCapUsd: Number(row.credit_cap_usd), perCouncilCapUsd: Number(row.per_council_cap_usd) };
        } else if (!input.allowOpenBeta) {
          return null;
        }
      } else if (!input.allowOpenBeta) {
        return null;
      }
      let wsId: WorkspaceId | null = null;
      for (let i = 0; i < 5; i += 1) {
        const candidate: WorkspaceId = `u_${randomBytes(6).toString('hex')}`;
        const insWs = await c.query('INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id', [candidate, 'Personal']);
        if ((insWs.rowCount ?? 0) > 0) { wsId = candidate; break; }
      }
      if (!wsId) throw new Error('Failed to allocate unique workspace ID');
      const now = new Date().toISOString(), displayName = input.displayName.trim().slice(0, 120);
      await c.query(
        `INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at) VALUES ($1,$2,$3,$4,FALSE,$5,$6)`,
        [norm, displayName, [wsId], [wsId], now, now],
      );
      await c.query(
        `INSERT INTO user_quotas (email, workspace_id, invite_id, max_councils, credit_cap_usd, per_council_cap_usd, councils_used, spend_usd, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8)`,
        [norm, wsId, inviteId, quotaCfg.maxCouncils, quotaCfg.creditCapUsd, quotaCfg.perCouncilCapUsd, now, now],
      );
      return { email: norm, displayName, allowedWorkspaces: [wsId], finalizeWorkspaces: [wsId], isAdmin: false, createdAt: now, updatedAt: now };
    });
  }
}
