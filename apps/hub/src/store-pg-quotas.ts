import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { formatWorkspaceLabel, ProtocolError, type WorkspaceId } from '@councilit/shared';
import { runPgTransaction } from './store-pg-auth.js';
import type {
  EmailIntakeJobRecord, EmailIntakeJobStatus, PushSubscriptionRecord,
  QuotaReserveOutcome, UserQuotaRecord, WorkspaceRecord,
} from './store-types.js';

export class PostgresQuotasAndOpsStore {
  constructor(private readonly pool: Pool) {}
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
    return runPgTransaction(this.pool, async (c) => {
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
    return runPgTransaction(this.pool, async (c) => {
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
  async listUserQuotas(): Promise<UserQuotaRecord[]> {
    const res = await this.pool.query('SELECT * FROM user_quotas ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapQuotaRow(r as Record<string, unknown>));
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
    return runPgTransaction(this.pool, async (c) => {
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
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number; workspaceDailyCapUsd?: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'workspace_daily_cap' | 'credit_cap'; limitUsd: number }> {
    const safeReserve = Number.isFinite(input.reserveUsd) && input.reserveUsd > 0 ? input.reserveUsd : 0;
    const wsCap = input.workspaceDailyCapUsd;
    return runPgTransaction(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('hosted_spend_global'))");
      const dupRes = await c.query('SELECT 1 FROM hosted_spend_events WHERE id = $1', [input.reservationId]);
      if (dupRes.rowCount) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
      if (wsCap !== undefined && Number.isFinite(wsCap) && wsCap > 0) {
        const wsDailyRes = await c.query(
          `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE workspace_id = $1 AND created_at >= NOW() - INTERVAL '24 hours'`,
          [input.workspaceId],
        );
        if (Number(wsDailyRes.rows[0]?.total ?? 0) + safeReserve > wsCap) {
          return { ok: false, code: 'workspace_daily_cap', limitUsd: wsCap };
        }
      }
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
    await runPgTransaction(this.pool, async (c) => {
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
