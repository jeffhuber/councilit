import { createHmac, randomUUID } from 'node:crypto';
import {
  assertWithinBudget,
  isSeatVendorVerified,
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
  normalizeVendor,
  type Council,
  type HandoffTraceEntry,
  type SeatConfig,
  type WorkspaceId,
} from '@councilit/shared';
import { resolveMailFromAddress } from './mail.js';
import type { CouncilStore } from './store.js';
import { postWebhookNoRedirect, resolveSafeWebhookTarget, type HostLookup, type SafeWebhookTarget } from './webhook-safety.js';

export interface RunnerCapabilities { claude: boolean; agy: boolean; codex: boolean; ollama: boolean; ollamaModels: string[]; }
export interface RunnerStatus { online: boolean; version: string | null; hostname: string | null; connectedAt: string | null; lastSeenAt?: string | null; capabilities: RunnerCapabilities | null; }

export interface RunnerJobPayload {
  jobId: string;
  councilId: string;
  workspaceId: string;
  seatId: string;
  vendor: string;
  modelId: string;
  phase: string;
  briefRevision: number;
  assignmentId?: string;
  leaseExpiresAt?: string;
  ephemeralToken?: string;
  prompt: string;
}

export interface RunnerBroker {
  isOnline(workspaceId?: string): boolean;
  dispatch(job: RunnerJobPayload): boolean;
  getStatus?(workspaceId?: string): RunnerStatus;
}

export interface WakeEventPayload {
  eventType: 'council.round_opened' | 'council.steered' | 'council.draft_ready' | 'council.closed';
  council: Council;
  targetSeats?: string[];
  detail: string;
  idempotencySalt?: string;
  force?: boolean;
  runnerOnly?: boolean;
}

export interface WorkspaceWebhookConfig {
  url: string;
  secret?: string;
}

export interface WakeAdapterConfig {
  devinWebhookUrl?: string;
  devinWebhookSecret?: string;
  devinWebhooksByWorkspace?: Partial<Record<WorkspaceId, WorkspaceWebhookConfig>>;
  grokWebhookUrl?: string;
  grokWebhookToken?: string;
  claudeRoutineUrl?: string;
  claudeRoutineToken?: string;
  resendApiKey?: string;
  mailFromAddress?: string;
  seatEmails?: Record<string, string>;
  webhookTimeoutMs?: number;
  allowLocalWebhooks?: boolean;
  webhookLookupImpl?: HostLookup;
  mintTurnToken?: (params: { workspaceId: WorkspaceId; councilId: string; seatId: string; vendor: string; modelId: string; assignmentId: string; expiresAt: string; vendorVerified: boolean; isChair?: boolean }) => Promise<string | null>;
}

export function signStandardWebhook(secret: string, webhookId: string, timestampSec: string, body: string): string {
  const sig = createHmac('sha256', secret).update(`${webhookId}.${timestampSec}.${body}`).digest('base64');
  return `v1,${sig}`;
}

export class WakeDispatcher {
  private sentIdempotency = new Set<string>();

  constructor(
    private readonly store: CouncilStore,
    private readonly runnerBroker: RunnerBroker,
    private readonly config: WakeAdapterConfig = {},
  ) {}

  validateWebhookUrl(raw: string): Promise<SafeWebhookTarget> {
    return resolveSafeWebhookTarget(raw, { allowLocal: this.config.allowLocalWebhooks, lookupImpl: this.config.webhookLookupImpl });
  }

  resolveDevinWebhook(workspaceId: WorkspaceId): WorkspaceWebhookConfig | null {
    const scoped = this.config.devinWebhooksByWorkspace?.[workspaceId];
    if (scoped?.url) return scoped;
    // Legacy single DEVIN_WEBHOOK_URL is scoped strictly to 'personal' so workspaces never share webhooks.
    if (workspaceId === 'personal' && this.config.devinWebhookUrl) {
      return { url: this.config.devinWebhookUrl, secret: this.config.devinWebhookSecret };
    }
    return null;
  }

  hasGrokWebhook(workspaceId: WorkspaceId): boolean {
    return workspaceId === 'personal' && Boolean(this.config.grokWebhookUrl);
  }

  async dispatch(event: WakeEventPayload): Promise<Array<{ seatId: string; channel: string; ok: boolean; detail: string }>> {
    const results: Array<{ seatId: string; channel: string; ok: boolean; detail: string }> = [];
    const { council } = event;
    if (council.paused) {
      return [{ seatId: 'all', channel: 'none', ok: false, detail: 'Council is paused by owner.' }];
    }

    const targets: SeatConfig[] = event.targetSeats
      ? council.seats.filter((s) => event.targetSeats!.includes(s.seatId))
      : council.seats;
    const timeoutMs = this.config.webhookTimeoutMs ?? 5_000;

    // 1) Dispatch per-seat wake adapters concurrently (push_runner runs synchronously on first tick)
    //    so slow external webhooks never delay dispatching leased seat turns.
    const wakeTraces: HandoffTraceEntry[] = [];
    const seatDeliveries = targets.map(async (seat) => {
      const salt = event.idempotencySalt ? `:${event.idempotencySalt}` : '';
      const idemKey = `seat:${seat.seatId}:${council.id}:${council.status}:r${council.round}:b${council.briefRevision}:${event.eventType}${salt}`;
      if (!event.force && this.sentIdempotency.has(idemKey)) return null;
      this.sentIdempotency.add(idemKey);

      let result: { seatId: string; channel: string; ok: boolean; detail: string };
      if (seat.wakeMode === 'push_runner') {
        const isChairSeat = seat.seatId === council.chairSeatId;
        const activeAsgn = [...council.assignments]
          .reverse()
          .find(
            (a) =>
              a.seatId === seat.seatId &&
              a.status === 'active' &&
              (a.phase === council.status ||
                (isChairSeat && council.status === 'degraded' && (a.phase === 'synthesizing' || a.phase === 'revising'))) &&
              a.briefRevision === council.briefRevision &&
              (!a.leaseExpiresAt || (Number.isFinite(Date.parse(a.leaseExpiresAt)) && Date.parse(a.leaseExpiresAt) > Date.now())),
          );
        const isChair = isChairSeat && Boolean(activeAsgn) && (council.status === 'synthesizing' || council.status === 'revising' || council.status === 'degraded');
        if (isChairSeat && !activeAsgn) {
          result = {
            seatId: seat.seatId,
            channel: 'local_runner',
            ok: false,
            detail: `No active matching assignment for Chair seat '${seat.seatId}' in phase '${council.status}'`,
          };
        } else {
          let ephemeralToken: string | undefined;
          if (this.runnerBroker.isOnline(council.workspaceId) && activeAsgn && this.config.mintTurnToken) {
            const expiresAt = activeAsgn.leaseExpiresAt || new Date(Date.now() + 10 * 60 * 1000).toISOString();
            const vendorVerified = isSeatVendorVerified(council, seat) && normalizeVendor(seat.vendor) !== 'custom';
            try {
              const minted = await this.config.mintTurnToken({
                workspaceId: council.workspaceId, councilId: council.id, seatId: seat.seatId,
                vendor: vendorVerified ? seat.vendor : 'custom',
                modelId: seat.modelId, assignmentId: activeAsgn.id, expiresAt, vendorVerified, isChair,
              });
              if (minted) ephemeralToken = minted;
            } catch { /* Non-fatal: runner falls back to provisioned seat token if minting fails. */ }
          }
          const sent = this.runnerBroker.dispatch({
            jobId: `job_${randomUUID().slice(0, 8)}`,
            councilId: council.id,
            workspaceId: council.workspaceId,
            seatId: seat.seatId,
            vendor: seat.vendor,
            modelId: seat.modelId,
            phase: activeAsgn?.phase ?? council.status,
            briefRevision: council.briefRevision,
            assignmentId: activeAsgn?.id,
            leaseExpiresAt: activeAsgn?.leaseExpiresAt,
            ...(ephemeralToken ? { ephemeralToken } : {}),
            prompt: isChair
              ? `Council ${council.id} (${council.title}): ${event.detail}. As Chair for brief_revision ${council.briefRevision}, call council_read and council_open, synthesize/revise the draft, and publish via council_propose_draft.`
              : `Council ${council.id} (${council.title}): ${event.detail}. Call council_read and respond for brief_revision ${council.briefRevision}.`,
          });
          if (!sent && ephemeralToken && activeAsgn) {
            await this.store.revokeTokensByAssignment(activeAsgn.id).catch(() => undefined);
          }
          result = {
            seatId: seat.seatId,
            channel: 'local_runner',
            ok: sent,
            detail: sent ? 'Dispatched over outbound WS' : `Runner offline for workspace '${council.workspaceId}'`,
          };
        }
      } else if (seat.wakeMode === 'push_devin_api') {
        const devinHook = this.resolveDevinWebhook(council.workspaceId);
        if (!devinHook) {
          result = {
            seatId: seat.seatId,
            channel: 'devin_webhook',
            ok: false,
            detail: `No Devin webhook configured for workspace '${council.workspaceId}'`,
          };
        } else {
          try {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (devinHook.secret) {
              headers['X-Webhook-Secret'] = devinHook.secret;
              headers.Authorization = `Bearer ${devinHook.secret}`;
            }
            const res = await fetch(devinHook.url, {
              method: 'POST',
              headers,
              signal: AbortSignal.timeout(timeoutMs),
              body: JSON.stringify({
                event_type: event.eventType,
                council_id: council.id,
                brief_revision: council.briefRevision,
                detail: event.detail,
              }),
            });
            result = { seatId: seat.seatId, channel: 'devin_webhook', ok: res.ok, detail: `HTTP ${res.status}` };
          } catch (err) {
            result = { seatId: seat.seatId, channel: 'devin_webhook', ok: false, detail: String(err) };
          }
        }
      } else if (seat.wakeMode === 'push_webhook') {
        if (council.workspaceId !== 'personal') {
          result = {
            seatId: seat.seatId,
            channel: 'routine_webhook',
            ok: false,
            detail: `Routine webhook is scoped strictly to 'personal' workspace (blocked for '${council.workspaceId}')`,
          };
        } else if (!this.config.grokWebhookUrl) {
          result = {
            seatId: seat.seatId,
            channel: 'routine_webhook',
            ok: false,
            detail: 'No routine webhook URL configured',
          };
        } else {
          try {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (this.config.grokWebhookToken) headers.Authorization = `Bearer ${this.config.grokWebhookToken}`;
            const res = await fetch(this.config.grokWebhookUrl, {
              method: 'POST',
              headers,
              signal: AbortSignal.timeout(timeoutMs),
              body: JSON.stringify({
                event_type: event.eventType,
                council_id: council.id,
                brief_revision: council.briefRevision,
                detail: event.detail,
              }),
            });
            result = { seatId: seat.seatId, channel: 'routine_webhook', ok: res.ok, detail: `HTTP ${res.status}` };
          } catch (err) {
            result = { seatId: seat.seatId, channel: 'routine_webhook', ok: false, detail: String(err) };
          }
        }
      } else if (seat.wakeMode === 'inbox_email') {
        if (council.workspaceId !== 'personal') {
          result = {
            seatId: seat.seatId,
            channel: 'email_doorbell',
            ok: false,
            detail: `Email doorbell is scoped strictly to 'personal' workspace (blocked for '${council.workspaceId}')`,
          };
        } else if (!this.config.resendApiKey || !this.config.seatEmails?.[seat.seatId]) {
          result = {
            seatId: seat.seatId,
            channel: 'email_doorbell',
            ok: false,
            detail: 'No email doorbell configured for seat',
          };
        } else {
          try {
            const res = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${this.config.resendApiKey}`,
                'Content-Type': 'application/json',
              },
              signal: AbortSignal.timeout(timeoutMs),
              body: JSON.stringify({
                from: resolveMailFromAddress(this.config.mailFromAddress),
                to: [this.config.seatEmails[seat.seatId]],
                subject: `[Council It · ${council.id} · Rev ${council.briefRevision}] ${council.title}`,
                text: `${event.detail}\n\nCall council_read(council_id="${council.id}") on mcp.councilit.ai/mcp to view your assignment.`,
              }),
            });
            result = { seatId: seat.seatId, channel: 'email_doorbell', ok: res.ok, detail: `HTTP ${res.status}` };
          } catch (err) {
            result = { seatId: seat.seatId, channel: 'email_doorbell', ok: false, detail: String(err) };
          }
        }
      } else if (seat.wakeMode === 'byok_api') {
        try {
          assertWithinBudget(council, 0);
          result = {
            seatId: seat.seatId,
            channel: 'byok_api',
            ok: true,
            detail: `Queued for byok_api within $${Math.min(council.budgetCapUsd, MAX_HOSTED_CLOUD_BUDGET_CAP_USD).toFixed(2)} cap`,
          };
        } catch (err) {
          result = {
            seatId: seat.seatId,
            channel: 'byok_api',
            ok: false,
            detail: err instanceof Error ? err.message : 'Paid cloud seat blocked by budget guard',
          };
        }
      } else {
        result = {
          seatId: seat.seatId,
          channel: seat.wakeMode,
          ok: true,
          detail: `Queued for ${seat.wakeMode} (no outbound webhook configured yet)`,
        };
      }

      const trace: HandoffTraceEntry = {
        id: `tr_${randomUUID().slice(0, 8)}`,
        councilId: council.id,
        seatId: seat.seatId,
        round: council.round,
        stage: 'wake_sent',
        detail: `${result.channel}: ${result.detail}`,
        createdAt: new Date().toISOString(),
      };
      return { result, trace };
    });

    // 2) Start SEP-3415 MCP Events deliveries concurrently with seat adapters (strictly workspace-scoped & time-bounded)
    const seatDeliveriesPromise = Promise.all(seatDeliveries);
    const subDeliveriesPromise = (async () => {
      if (event.runnerOnly) return [];
      const subs = await this.store.listSubscriptions(council.id, council.workspaceId);
      const uniqueTokenIds = [
        ...new Set(subs.map((s) => s.tokenId).filter((id): id is string => typeof id === 'string' && id.length > 0)),
      ];
      const tokenEntries = await Promise.all(
        uniqueTokenIds.map(async (id) => [id, await this.store.findTokenById(id)] as const),
      );
      const tokensById = new Map(tokenEntries);
      const subDeliveries: Array<Promise<{ seatId: string; channel: string; ok: boolean; detail: string }>> = [];
      for (const sub of subs) {
        if (sub.workspaceId !== council.workspaceId) continue;
        if (sub.councilId !== null && sub.councilId !== council.id) continue;
        let isOwnerSub = false;
        if (sub.tokenId) {
          const boundTok = tokensById.get(sub.tokenId) ?? null;
          if (!boundTok || boundTok.workspaceId !== council.workspaceId || boundTok.seatId !== sub.seatId) continue;
          if (boundTok.councilId !== null && boundTok.councilId !== council.id) continue;
          isOwnerSub = boundTok.scopes.includes('council:owner');
          if (
            boundTok.councilId === null &&
            !isOwnerSub &&
            boundTok.scopes.includes('council:chair') &&
            council.chairSeatId !== boundTok.seatId
          ) {
            continue;
          }
          if (!isOwnerSub) {
            const seatedSub = council.seats.find((s) => s.seatId === sub.seatId);
            if (!seatedSub) continue;
            const tokVendor = normalizeVendor(boundTok.vendor);
            const seatedVendor = normalizeVendor(seatedSub.vendor);
            const canUpgrade =
              seatedVendor === 'custom' &&
              tokVendor !== 'custom' &&
              boundTok.scopes.includes('council:vendor_verified');
            if (tokVendor !== 'custom' && seatedVendor !== tokVendor && !canUpgrade) continue;
          }
        } else if (sub.isAdmin) {
          isOwnerSub = true;
        } else {
          // Fail closed on legacy unbound non-admin subscriptions without a verifiable active token.
          continue;
        }
        if (sub.councilId === null && !isOwnerSub && council.chairSeatId !== sub.seatId) continue;
        const seatAuthorized = isOwnerSub || council.seats.some((s) => s.seatId === sub.seatId);
        if (!seatAuthorized) continue;
        if (!sub.eventTypes.includes(event.eventType) && !sub.eventTypes.includes('*')) continue;
        const salt = event.idempotencySalt ? `:${event.idempotencySalt}` : '';
        const key = `sep3415:${sub.id}:${council.id}:${council.status}:r${council.round}:b${council.briefRevision}:${event.eventType}${salt}`;
        if (this.sentIdempotency.has(key)) continue;
        this.sentIdempotency.add(key);

        const body = JSON.stringify({
          event_type: event.eventType,
          council_id: council.id,
          round: council.round,
          brief_revision: council.briefRevision,
          detail: event.detail,
          timestamp: new Date().toISOString(),
        });
        const webhookId = `msg_${randomUUID().slice(0, 12)}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const signature = signStandardWebhook(sub.signingSecret, webhookId, ts, body);

        subDeliveries.push(
          (async () => {
            try {
              const deadline = Date.now() + timeoutMs;
              let dnsTimer: NodeJS.Timeout | undefined;
              const target = await Promise.race([
                this.validateWebhookUrl(sub.webhookUrl),
                new Promise<never>((_, reject) => {
                  dnsTimer = setTimeout(() => reject(new Error(`webhook timed out after ${timeoutMs}ms`)), timeoutMs);
                }),
              ]).finally(() => clearTimeout(dnsTimer));
              const status = await postWebhookNoRedirect(
                target,
                { 'Content-Type': 'application/json', 'webhook-id': webhookId, 'webhook-timestamp': ts, 'webhook-signature': signature },
                body,
                Math.max(1, deadline - Date.now()),
              );
              const redirected = status >= 300 && status < 400;
              return { seatId: sub.seatId, channel: 'sep3415_webhook', ok: status >= 200 && status < 300, detail: redirected ? `HTTP ${status} (redirects are not followed)` : `HTTP ${status}` };
            } catch (err) {
              return {
                seatId: sub.seatId,
                channel: 'sep3415_webhook',
                ok: false,
                detail: err instanceof Error ? err.message : 'webhook delivery error',
              };
            }
          })(),
        );
      }
      return Promise.all(subDeliveries);
    })();

    const [seatOutcomes, subOutcomes] = await Promise.all([seatDeliveriesPromise, subDeliveriesPromise]);
    for (const outcome of seatOutcomes) {
      if (!outcome) continue;
      results.push(outcome.result);
      council.handoffTrace.push(outcome.trace);
      wakeTraces.push(outcome.trace);
    }
    results.push(...subOutcomes);

    if (wakeTraces.length > 0) {
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const fresh = await this.store.getCouncil(council.id);
          if (!fresh) break;
          const prevUpdatedAt = fresh.updatedAt;
          const prevNextCursor = fresh.nextCursor;
          const existingTraceIds = new Set(fresh.handoffTrace.map((t) => t.id));
          const toAppend = wakeTraces.filter((t) => !existingTraceIds.has(t.id));
          if (toAppend.length === 0) break;
          if (fresh.paused && !fresh.pausedAt) fresh.pausedAt = prevUpdatedAt;
          fresh.handoffTrace.push(...toAppend);
          const prevMs = Date.parse(fresh.updatedAt);
          fresh.updatedAt = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
          const saved = await this.store.saveCouncilIfUnchanged(
            fresh,
            prevUpdatedAt,
            prevNextCursor,
            'council.wake_sent',
            'system',
          );
          if (saved) break;
        }
      } catch {
        // Best-effort wake trace persistence; never fail committed callers after wakes have been dispatched.
      }
    }

    return results;
  }
}
