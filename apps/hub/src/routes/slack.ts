import { createHash, randomUUID } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import {
  acceptDraft, createCouncil, MAX_HOSTED_CLOUD_BUDGET_CAP_USD, ProtocolError, WorkspaceIdSchema,
  type Council, type SeatConfig, type WorkspaceId,
} from '@councilit/shared';
import type { HostedCloudSeatRunner } from '../cloud-seats.js';
import {
  ACCEPTABLE_SLACK_STATUSES, buildSlackCouncilBlocks, isValidSlackResponseUrl,
  parseSlackCouncilCommand, postSlackResponseUrl, verifySlackSignature,
} from '../slack.js';
import type { CouncilStore } from '../store.js';

export interface SlackIntegrationConfig {
  signingSecret?: string; allowedTeamIds?: string[]; allowedChannelIds?: string[]; allowedUserIds?: string[];
  allowedApproverUserIds?: string[]; defaultWorkspace?: WorkspaceId; allowedWorkspaces?: WorkspaceId[];
  allowPaidCloud?: boolean; budgetCapUsd?: number; commandsPerUserPerHour?: number; fetchImpl?: typeof fetch; nowMs?: () => number;
}

export interface SlackRouteDeps {
  store: CouncilStore; cloudSeats: HostedCloudSeatRunner; publicBaseUrl: string;
  scanFields: (fields: Array<{ field: string; text: string }>) => Array<{ field: string; kind: string; label: string; preview: string }>;
  onCouncilCreated: (council: Council) => Promise<void>;
  mutateCouncilCas: <T>(councilId: string, eventType: string | ((c: Council) => string), actorSeatId: string, mutate: (c: Council) => T) => Promise<{ council: Council; value: T } | null>;
  onAcceptedRubricTrigger: (council: Council) => void;
  config?: SlackIntegrationConfig;
}

type SlackRequest = Request & { rawBody?: string };
const COUNCIL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const parseCsv = (raw?: string) => (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const cleanStr = (raw: unknown, max = 80) => (typeof raw === 'string' ? raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function mountSlackRoutes(app: Express, deps: SlackRouteDeps): { onCouncilUpdated: (council: Council) => Promise<void> } {
  const cfg = deps.config ?? {}, nowMs = cfg.nowMs ?? Date.now;
  const signingSecret = (cfg.signingSecret ?? process.env.SLACK_SIGNING_SECRET ?? '').trim();
  const allowedTeams = new Set((cfg.allowedTeamIds ?? parseCsv(process.env.SLACK_ALLOWED_TEAM_IDS)).map((s) => s.trim()).filter(Boolean));
  const allowedChannels = new Set((cfg.allowedChannelIds ?? parseCsv(process.env.SLACK_ALLOWED_CHANNEL_IDS)).map((s) => s.trim()).filter(Boolean));
  const allowedUsers = new Set((cfg.allowedUserIds ?? parseCsv(process.env.SLACK_ALLOWED_USER_IDS)).map((s) => s.trim()).filter(Boolean));
  const allowedApprovers = new Set((cfg.allowedApproverUserIds ?? parseCsv(process.env.SLACK_ALLOWED_APPROVER_USER_IDS)).map((s) => s.trim()).filter(Boolean));

  const rawDefaultWs = cfg.defaultWorkspace ?? process.env.SLACK_DEFAULT_WORKSPACE?.trim();
  const parsedDefaultWs = rawDefaultWs ? WorkspaceIdSchema.safeParse(rawDefaultWs.toLowerCase()) : { success: true as const, data: 'personal' as WorkspaceId };
  const defaultWorkspace: WorkspaceId | null = parsedDefaultWs.success ? parsedDefaultWs.data : null;

  const rawWsList = cfg.allowedWorkspaces ?? (process.env.SLACK_ALLOWED_WORKSPACES?.trim() ? parseCsv(process.env.SLACK_ALLOWED_WORKSPACES) : undefined);
  const allowedWorkspaces = new Set<WorkspaceId>();
  if (rawWsList !== undefined) {
    const parsed = rawWsList.map((w) => WorkspaceIdSchema.safeParse(String(w).trim().toLowerCase()));
    if (parsed.length > 0 && parsed.every((r) => r.success)) parsed.forEach((r) => { if (r.success) allowedWorkspaces.add(r.data); });
  } else if (defaultWorkspace) allowedWorkspaces.add(defaultWorkspace);

  const allowPaidCloud = cfg.allowPaidCloud ?? (process.env.SLACK_ALLOW_PAID_CLOUD === 'true');
  const envCap = process.env.SLACK_BUDGET_CAP_USD?.trim(), hasExplicitCap = cfg.budgetCapUsd !== undefined || Boolean(envCap);
  const rawCap = cfg.budgetCapUsd ?? (envCap ? Number(envCap) : 2.0);
  const budgetCapUsd = hasExplicitCap ? (Number.isFinite(rawCap) && rawCap >= 0 ? Math.min(rawCap, MAX_HOSTED_CLOUD_BUDGET_CAP_USD) : 0) : 2.0;

  const rawRate = cfg.commandsPerUserPerHour ?? Number(process.env.SLACK_COMMANDS_PER_USER_PER_HOUR?.trim() || 10);
  const commandsPerUserPerHour = Number.isFinite(rawRate) && rawRate >= 0 ? Math.floor(rawRate) : 10;
  const actorChains = new Map<string, Promise<unknown>>();
  const withActorLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (actorChains.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    actorChains.set(key, tail);
    void tail.then(() => { if (actorChains.get(key) === tail) actorChains.delete(key); });
    return run;
  };
  const recentCommands = new Map<string, { expiresAtMs: number; replyPromise: Promise<{ status: number; body: Record<string, unknown> }> }>();
  const pendingResponses = new Map<string, { responseUrl: string; expiresAtMs: number; lastDraftHash?: string }>();
  const pruneMap = <T extends { expiresAtMs: number }>(m: Map<string, T>, max: number) => {
    const now = nowMs();
    for (const [k, v] of m) if (v.expiresAtMs <= now) m.delete(k);
    while (m.size >= max) m.delete(m.keys().next().value!);
  };

  const slackUrlencoded = express.urlencoded({ extended: false, limit: '256kb', verify: (req, _res, buf) => { (req as SlackRequest).rawBody = buf.toString('utf8'); } });
  const runVerified = (req: Request, res: Response, fn: () => Promise<void>): void => {
    if (!signingSecret) { res.status(503).json({ error: 'slack_not_configured' }); return; }
    slackUrlencoded(req, res, (err) => {
      if (err) { res.status(typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 400).json({ error: 'invalid_payload' }); return; }
      const valid = verifySlackSignature({ signingSecret, timestamp: req.header('x-slack-request-timestamp') ?? undefined, signature: req.header('x-slack-signature') ?? undefined, rawBody: (req as SlackRequest).rawBody, nowMs: nowMs() });
      if (!valid) { res.status(401).json({ error: 'invalid_slack_signature' }); return; }
      void fn().catch((e) => { console.error('[councilit-hub] slack route error:', e); if (!res.headersSent) res.status(500).json({ error: 'slack_handler_failed' }); });
    });
  };
  const allowCaller = (res: Response, teamId: string, channelId: string, userId: string): boolean => {
    if (allowedTeams.size === 0 || (allowedUsers.size === 0 && allowedChannels.size === 0)) { res.status(403).json({ error: 'slack_allowlist_not_configured' }); return false; }
    if (!allowedTeams.has(teamId)) { res.status(403).json({ error: 'forbidden_slack_team' }); return false; }
    if (allowedChannels.size > 0 && !allowedChannels.has(channelId)) { res.status(403).json({ error: 'forbidden_slack_channel' }); return false; }
    if (allowedUsers.size > 0 && !allowedUsers.has(userId)) { res.status(403).json({ error: 'forbidden_slack_user' }); return false; }
    return true;
  };

  app.post('/api/integrations/slack/commands', (req: Request, res: Response) => {
    runVerified(req, res, async () => {
      const body = asObj(req.body);
      const userId = cleanStr(body.user_id, 64).replace(/[^A-Za-z0-9._-]/g, '');
      if (!allowCaller(res, cleanStr(body.team_id, 64), cleanStr(body.channel_id, 64), userId)) return;
      if (cleanStr(body.command, 64).toLowerCase() !== '/council') { res.status(400).json({ error: 'unsupported_slack_command' }); return; }

      const rawText = typeof body.text === 'string' ? body.text : '';
      const rateLimitedBody = { response_type: 'ephemeral', error: 'slack_rate_limited', text: `Rate limit reached: at most ${commandsPerUserPerHour} \`/council\` commands per hour. Try again later.` };
      const piiBlocked = () => { res.status(200).json({ response_type: 'ephemeral', text: 'Blocked: potential secret or PII detected. Redact sensitive values before running `/council`.' }); };
      if (deps.scanFields([{ field: 'Command', text: rawText }]).length > 0) { piiBlocked(); return; }
      const parsed = parseSlackCouncilCommand(rawText);
      if (!parsed.ok) { res.status(200).json({ response_type: 'ephemeral', text: parsed.error }); return; }
      if (deps.scanFields([{ field: 'Problem', text: parsed.problem }]).length > 0) { piiBlocked(); return; }

      const workspaceId = parsed.requestedWorkspace ?? defaultWorkspace;
      if (!workspaceId || !allowedWorkspaces.has(workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }

      pruneMap(recentCommands, 500);
      const triggerId = cleanStr(body.trigger_id, 128);
      const dedupeKey = triggerId ? `trig:${triggerId}` : `sig:${createHash('sha256').update(`${req.header('x-slack-request-timestamp') ?? ''}:${(req as SlackRequest).rawBody ?? ''}`).digest('hex')}`;
      const existing = recentCommands.get(dedupeKey);
      if (existing) { const out = await existing.replyPromise; res.status(out.status).json(out.body); return; }
      const actor = userId ? `slack:${userId}` : 'slack:unknown';

      const replyPromise = withActorLock(actor, async (): Promise<{ status: number; body: Record<string, unknown> }> => {
        if ((await deps.store.countCouncilsCreatedBySince(actor, new Date(nowMs() - 60 * 60_000).toISOString())) >= commandsPerUserPerHour) return { status: 200, body: rateLimitedBody };
        const [models, providers] = [await deps.cloudSeats.getEffectiveModels(workspaceId), deps.cloudSeats.getConfiguredProviders()];
        const hosted: SeatConfig[] = ([
          providers.anthropic && ['cloud-claude', 'Claude', 'anthropic', models.anthropic],
          providers.openai && ['cloud-openai', 'OpenAI', 'openai', models.openai],
          providers.google && ['cloud-gemini', 'Gemini', 'google', models.google],
          deps.cloudSeats.hasDirectXaiKey() && ['cloud-grok', 'Grok (xAI)', 'xai', deps.cloudSeats.getXaiModel()],
        ].filter(Boolean) as Array<[string, string, string, string]>).map(([seatId, displayName, vendor, modelId]) => ({
          seatId, displayName, vendor, vendorVerified: true, modelId, wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300,
        }));
        const usePaidCloud = allowPaidCloud && budgetCapUsd > 0 && hosted.length > 0;
        const seats: SeatConfig[] = usePaidCloud
          ? [{ seatId: 'hub-chair', displayName: 'Hub Chair', vendor: hosted[0].vendor, vendorVerified: true, modelId: hosted[0].modelId, wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 }, ...hosted]
          : [
              { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: false, modelId: 'vendor-managed', wakeMode: 'manual', role: 'chair', leaseSeconds: 900 },
              ...([['claude-code', 'Claude Code', 'anthropic'], ['codex', 'Codex', 'openai'], ['antigravity', 'Antigravity', 'google']] as const).map(
                ([seatId, displayName, vendor]) => ({ seatId, displayName, vendor, vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'push_runner' as const, role: 'proposer' as const, leaseSeconds: 900 }),
              ),
            ];
        const council = createCouncil({
          id: `CI-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`, workspaceId,
          title: parsed.title, problem: parsed.problem, dataClass: parsed.dataClass,
          deliberationDepth: parsed.deliberationDepth, enableWebGrounding: parsed.enableWebGrounding,
          allowPaidCloudSeats: usePaidCloud, budgetCapUsd, chairSeatId: 'hub-chair', seats,
        });
        if (!(await deps.store.createCouncilIfAbsent(council, 'council.created', actor))) return { status: 409, body: { error: 'council_id_collision' } };
        const responseUrl = typeof body.response_url === 'string' ? body.response_url.trim() : '';
        if (responseUrl && isValidSlackResponseUrl(responseUrl)) { pruneMap(pendingResponses, 500); pendingResponses.set(council.id, { responseUrl, expiresAtMs: nowMs() + 30 * 60_000 }); }
        void deps.onCouncilCreated(council).catch((e) => console.error(`[councilit-hub] slack onCouncilCreated error on ${council.id}:`, e));
        return { status: 200, body: { response_type: parsed.dataClass === 'confidential' ? 'ephemeral' : 'in_channel', ...buildSlackCouncilBlocks(council, deps.publicBaseUrl) } };
      });
      recentCommands.set(dedupeKey, { expiresAtMs: nowMs() + 5 * 60_000, replyPromise });
      try {
        const out = await replyPromise;
        if (out.status !== 200) recentCommands.delete(dedupeKey);
        res.status(out.status).json(out.body);
      } catch (err) { recentCommands.delete(dedupeKey); throw err; }
    });
  });

  app.post('/api/integrations/slack/interactions', (req: Request, res: Response) => {
    runVerified(req, res, async () => {
      const rawPayload = typeof asObj(req.body).payload === 'string' ? String(asObj(req.body).payload) : '';
      let payload: Record<string, unknown>;
      try {
        const p = JSON.parse(rawPayload) as unknown;
        if (!p || typeof p !== 'object' || Array.isArray(p)) { res.status(400).json({ error: 'invalid_interaction_payload' }); return; }
        payload = p as Record<string, unknown>;
      } catch { res.status(400).json({ error: 'invalid_interaction_payload' }); return; }

      const user = asObj(payload.user), userId = cleanStr(user.id, 64).replace(/[^A-Za-z0-9._-]/g, '');
      if (!allowCaller(res, cleanStr(asObj(payload.team).id ?? user.team_id, 64), cleanStr(asObj(payload.channel).id, 64), userId)) return;
      if (payload.type !== 'block_actions' || !Array.isArray(payload.actions)) { res.status(200).json({ ok: true, ignored: true }); return; }
      const action = payload.actions.find((a) => a && typeof a === 'object' && (a as Record<string, unknown>).action_id === 'council_accept_draft') as Record<string, unknown> | undefined;
      if (!action) { res.status(200).json({ ok: true }); return; }
      if (!userId) { res.status(400).json({ error: 'missing_slack_user' }); return; }
      if (allowedApprovers.size === 0 || !allowedApprovers.has(userId)) { res.status(403).json({ error: 'forbidden_slack_approver' }); return; }
      const userName = cleanStr(user.name ?? user.username, 100) || userId;

      let councilId = '', draftHash = '';
      try {
        const val = asObj(JSON.parse(typeof action.value === 'string' ? action.value : ''));
        councilId = typeof val.councilId === 'string' ? val.councilId.trim() : '';
        draftHash = typeof val.draftHash === 'string' ? val.draftHash.trim() : '';
      } catch { /* validated below */ }
      if (!COUNCIL_ID_RE.test(councilId) || !draftHash || draftHash.length > 128) { res.status(400).json({ error: 'invalid_action_value' }); return; }

      const responseUrl = typeof payload.response_url === 'string' ? payload.response_url.trim() : '';
      try {
        const locked = await deps.mutateCouncilCas(councilId, 'council.accepted', `slack:${userId}`, (council) => {
          if (!allowedWorkspaces.has(council.workspaceId)) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Council workspace is not permitted.');
          if (council.status === 'killed') throw new ProtocolError('COUNCIL_CLOSED', 'Council is closed.');
          if (council.status === 'accepted') throw new ProtocolError('ALREADY_ACCEPTED', 'Council draft has already been accepted.');
          return acceptDraft(council, `slack:${userId}`, draftHash, undefined, { actorName: userName });
        });
        if (!locked) { res.status(200).json({ response_type: 'ephemeral', replace_original: false, error: 'not_found', text: 'Council unavailable.' }); return; }
        pendingResponses.delete(locked.council.id);
        deps.onAcceptedRubricTrigger(locked.council);
        const reply = { replace_original: true, ...buildSlackCouncilBlocks(locked.council, deps.publicBaseUrl) };
        if (responseUrl) void postSlackResponseUrl(responseUrl, reply, cfg.fetchImpl).catch(() => undefined);
        res.status(200).json(reply);
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'FORBIDDEN_WORKSPACE') { res.status(403).json({ error: 'forbidden_workspace' }); return; }
        const errReply = { response_type: 'ephemeral', replace_original: false, error: err instanceof ProtocolError ? err.code.toLowerCase() : 'accept_failed', text: err instanceof ProtocolError ? `Cannot accept draft: ${err.message}` : 'Cannot accept draft right now; please retry in the War Room.' };
        if (responseUrl) void postSlackResponseUrl(responseUrl, errReply, cfg.fetchImpl).catch(() => undefined);
        res.status(200).json(errReply);
      }
    });
  });

  return {
    onCouncilUpdated: async (council: Council) => {
      const entry = pendingResponses.get(council.id);
      if (!entry) return;
      if (nowMs() > entry.expiresAtMs || council.status === 'killed' || council.status === 'accepted') { pendingResponses.delete(council.id); return; }
      const latest = council.drafts[council.drafts.length - 1];
      if (!latest || latest.briefRevision !== council.briefRevision || !ACCEPTABLE_SLACK_STATUSES.has(council.status) || entry.lastDraftHash === latest.draftHash) return;
      const prevHash = entry.lastDraftHash;
      entry.lastDraftHash = latest.draftHash;
      try {
        await postSlackResponseUrl(entry.responseUrl, { response_type: council.dataClass === 'confidential' ? 'ephemeral' : 'in_channel', replace_original: false, ...buildSlackCouncilBlocks(council, deps.publicBaseUrl) }, cfg.fetchImpl);
      } catch (err) { entry.lastDraftHash = prevHash; throw err; }
    },
  };
}
