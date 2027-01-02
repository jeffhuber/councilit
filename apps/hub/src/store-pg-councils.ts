import type { Pool } from 'pg';
import { formatWorkspaceLabel, ProtocolError, type Council, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import { hydrateCouncil } from './store-memory-councils.js';
import { runPgTransaction, type PgQueryClient } from './store-pg-auth.js';
import type { CouncilFileOps } from './store-types.js';

export class PostgresCouncilsStore {
  constructor(private readonly pool: Pool) {}

  private async runCancelableTx(fn: (client: PgQueryClient) => Promise<boolean>): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ok = await fn(client);
      await client.query(ok ? 'COMMIT' : 'ROLLBACK');
      return ok;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private hydrateRow(r: Record<string, unknown>): Council {
    const council = hydrateCouncil(r.state_json as Council);
    council.projectId = (r.project_id as string | null) ?? null;
    council.archived = Boolean(r.archived);
    council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
    return council;
  }

  private councilInsertParams(council: Council): unknown[] {
    return [
      council.id, council.workspaceId, council.projectId ?? null, council.title, council.category, council.dataClass, council.mode,
      council.status, Boolean(council.archived), council.briefRevision, council.chairSeatId, JSON.stringify(council), council.createdAt, council.updatedAt,
    ];
  }

  private async insertCouncilFile(client: PgQueryClient, file: StoredAttachmentFile): Promise<void> {
    await client.query(
      `INSERT INTO council_files (id, council_id, workspace_id, filename, mime_type, size_bytes, sha256, data_bytes, extracted_text, exif_stripped, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        file.id, file.councilId, file.workspaceId, file.filename, file.mimeType, file.sizeBytes,
        file.sha256, file.dataBytes, file.extractedText ?? null, file.exifStripped, file.createdAt,
      ],
    );
  }

  private async recordCouncilMutation(client: PgQueryClient, council: Council, eventType: string, actorSeatId: string): Promise<void> {
    await client.query(
      'INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json) VALUES ($1, $2, $3, $4)',
      [council.id, eventType, actorSeatId, JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision })],
    );
    await this.upsertSeatRuns(client, council);
    await this.upsertSeatEvaluations(client, council);
  }

  private async upsertSeatRuns(client: PgQueryClient, council: Council): Promise<void> {
    for (const m of Object.values(council.seatMetrics)) {
      await client.query(
        `INSERT INTO seat_runs (
          id, council_id, workspace_id, category, seat_id, vendor, model_id, wake_mode,
          latency_ms, cost_usd, cost_acus, timed_out, citations_checked, citations_passed,
          p0_raised, p0_accepted, p1_raised, p1_accepted, solo_catches, blind_winner, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW())
        ON CONFLICT (id) DO UPDATE SET
          vendor = EXCLUDED.vendor, model_id = EXCLUDED.model_id, latency_ms = EXCLUDED.latency_ms,
          cost_usd = EXCLUDED.cost_usd, cost_acus = EXCLUDED.cost_acus, timed_out = EXCLUDED.timed_out,
          citations_checked = EXCLUDED.citations_checked, citations_passed = EXCLUDED.citations_passed,
          p0_raised = EXCLUDED.p0_raised, p0_accepted = EXCLUDED.p0_accepted, p1_raised = EXCLUDED.p1_raised,
          p1_accepted = EXCLUDED.p1_accepted, solo_catches = EXCLUDED.solo_catches,
          blind_winner = EXCLUDED.blind_winner, updated_at = NOW()`,
        [
          `${council.id}:${m.seatId}`, council.id, council.workspaceId, m.category, m.seatId, m.vendor, m.modelId, m.wakeMode,
          m.latencyMs, m.costUsd, m.costAcus, m.timedOut, m.citationsChecked, m.citationsPassed,
          m.p0Raised, m.p0Accepted, m.p1Raised, m.p1Accepted, m.soloCatches, m.blindWinner,
        ],
      );
    }
  }

  private async upsertSeatEvaluations(client: PgQueryClient, council: Council): Promise<void> {
    const evals = Array.isArray(council.evaluations) ? council.evaluations : [];
    const keepIds = evals.map((e) => e.id);
    if (keepIds.length === 0) {
      await client.query('DELETE FROM seat_evaluations WHERE council_id = $1', [council.id]);
      return;
    }
    await client.query('DELETE FROM seat_evaluations WHERE council_id = $1 AND NOT (id = ANY($2::text[]))', [council.id, keepIds]);
    for (const ev of evals) {
      await client.query(
        `INSERT INTO seat_evaluations (
          id, council_id, seat_id, vendor, model_id, category, evaluator_type,
          judge_model_id, blind_winner, scores_json, notes, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET
          judge_model_id = EXCLUDED.judge_model_id, blind_winner = EXCLUDED.blind_winner,
          scores_json = EXCLUDED.scores_json, notes = EXCLUDED.notes
        WHERE seat_evaluations.council_id = EXCLUDED.council_id`,
        [
          ev.id, council.id, ev.seatId, ev.vendor, ev.modelId, ev.category, ev.evaluatorType,
          ev.judgeModelId ?? null, ev.blindWinner, ev.scores ? JSON.stringify(ev.scores) : null, ev.notes ?? null, ev.createdAt,
        ],
      );
    }
  }

  async createCouncilIfAbsent(council: Council, eventType = 'council.created', actorSeatId = 'owner', attachmentFiles: StoredAttachmentFile[] = []): Promise<boolean> {
    return this.runCancelableTx(async (client) => {
      await client.query(
        'INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [council.workspaceId, formatWorkspaceLabel(council.workspaceId)],
      );
      const ins = await client.query(
        `INSERT INTO councils (id, workspace_id, project_id, title, category, data_class, mode, status, archived, brief_revision, chair_seat_id, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        this.councilInsertParams(council),
      );
      if (ins.rowCount === 0) return false;
      for (const file of attachmentFiles) await this.insertCouncilFile(client, file);
      await this.recordCouncilMutation(client, council, eventType, actorSeatId);
      return true;
    });
  }

  async saveCouncil(council: Council, eventType = 'council.updated', actorSeatId = 'system'): Promise<void> {
    await runPgTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO councils (id, workspace_id, project_id, title, category, data_class, mode, status, archived, brief_revision, chair_seat_id, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
           project_id = EXCLUDED.project_id, title = EXCLUDED.title, status = EXCLUDED.status,
           archived = EXCLUDED.archived, brief_revision = EXCLUDED.brief_revision,
           chair_seat_id = EXCLUDED.chair_seat_id, state_json = EXCLUDED.state_json, updated_at = EXCLUDED.updated_at`,
        this.councilInsertParams(council),
      );
      await this.recordCouncilMutation(client, council, eventType, actorSeatId);
    });
  }

  async saveCouncilIfUnchanged(
    council: Council, expectedUpdatedAt: string, expectedNextCursor: number,
    eventType = 'council.updated', actorSeatId = 'system', consumeTokenId?: string, fileOps?: CouncilFileOps,
  ): Promise<boolean> {
    return this.runCancelableTx(async (client) => {
      if (consumeTokenId) {
        const tok = await client.query(
          'UPDATE seat_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) RETURNING id',
          [consumeTokenId],
        );
        if ((tok.rowCount ?? 0) === 0) {
          throw new ProtocolError('TOKEN_ALREADY_USED', 'Ephemeral turn token has already been consumed or expired.');
        }
      }
      const upd = await client.query(
        `UPDATE councils
         SET project_id = $2, title = $3, status = $4, archived = $5, brief_revision = $6, chair_seat_id = $7, state_json = $8, updated_at = $9
         WHERE id = $1 AND state_json->>'updatedAt' = $10 AND (state_json->>'nextCursor')::int = $11`,
        [
          council.id, council.projectId ?? null, council.title, council.status, Boolean(council.archived),
          council.briefRevision, council.chairSeatId, JSON.stringify(council), council.updatedAt, expectedUpdatedAt, expectedNextCursor,
        ],
      );
      if ((upd.rowCount ?? 0) === 0) return false;
      await this.recordCouncilMutation(client, council, eventType, actorSeatId);
      if (fileOps?.deletedIds?.length) {
        await client.query('DELETE FROM council_files WHERE council_id = $1 AND id = ANY($2::text[])', [council.id, fileOps.deletedIds]);
      }
      for (const file of fileOps?.added ?? []) {
        if (file.councilId !== council.id || file.workspaceId !== council.workspaceId) {
          throw new ProtocolError('INVALID_ATTACHMENT', `Attachment '${file.id}' does not match council ${council.id}/${council.workspaceId}.`);
        }
        await this.insertCouncilFile(client, file);
      }
      return true;
    });
  }

  async getCouncil(id: string): Promise<Council | null> {
    const res = await this.pool.query('SELECT project_id, archived, state_json FROM councils WHERE id = $1', [id]);
    return res.rowCount === 0 ? null : this.hydrateRow(res.rows[0] as Record<string, unknown>);
  }

  async listCouncils(workspaceId?: WorkspaceId): Promise<Council[]> {
    const res = workspaceId
      ? await this.pool.query('SELECT project_id, archived, state_json FROM councils WHERE workspace_id = $1 ORDER BY updated_at DESC', [workspaceId])
      : await this.pool.query('SELECT project_id, archived, state_json FROM councils ORDER BY updated_at DESC');
    return res.rows.map((r) => this.hydrateRow(r as Record<string, unknown>));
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
       WHERE status NOT IN ('accepted', 'killed') AND COALESCE((state_json->>'paused')::boolean, false) = false
         AND (status IN ('round1_blind', 'synthesizing', 'critiquing', 'revising')
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(state_json->'assignments', '[]'::jsonb)) AS a WHERE a->>'status' = 'active'))`,
    );
    return res.rows.map((r) => this.hydrateRow(r as Record<string, unknown>));
  }
}
