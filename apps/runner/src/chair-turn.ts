import { McpAuthError, type StagedAttachments } from './attachments.js';
import { SkipTurnError, runSeatCli, type SeatCliExecOptions } from './cli-exec.js';
import {
  buildChairPrompt, findMissingBlockingFindingIds, parseChairDraftOutput, resolveCliKind, selectPromptDelta,
  type DeltaItemView, type OpenBlockingFindingView, type ParsedChairDisposition, type ParsedChairDraft, type RunnerTurnOptions,
} from './parsers.js';

export const DEFAULT_MCP_HTTP_TIMEOUT_MS = 30_000;

export interface RunnerJob {
  jobId: string;
  councilId: string;
  workspaceId?: string;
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

export interface ActiveAssignmentView {
  id?: string;
  seatId?: string;
  phase?: string;
  status?: string;
  draftHash?: string | null;
  leaseExpiresAt?: string;
}

export interface TurnViewExpectation {
  seatId: string;
  phase: string;
  briefRevision: number;
  assignmentId: string;
  kind: 'proposal' | 'critique' | 'chair';
  targetDraftHash: string | null;
}

export interface TurnOutcome {
  posted: boolean;
  pendingToken?: boolean;
  failedToken?: string;
  detail: string;
}

export interface ChairTurnDeps {
  hubHttpUrl: string;
  mcpTimeoutMs?: number;
  codexModel: string;
  ollamaModel: string;
  ollamaHost?: string;
  jobTimeoutMs: number;
  hasExplicitTimeoutEnv: boolean;
  resolveJobToken: (job: Pick<RunnerJob, 'seatId' | 'councilId' | 'ephemeralToken'>, workspaceId: string) => { token: string | null; isEphemeral: boolean };
  runSeatCli?: typeof runSeatCli;
  callHubMcp?: (token: string, toolName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export class PendingTokenError extends Error {
  constructor(message: string, public readonly failedToken?: string) {
    super(message);
    this.name = 'PendingTokenError';
  }
}

export async function callHubMcp(
  hubHttpUrl: string,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = DEFAULT_MCP_HTTP_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(`${hubHttpUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: toolName, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) throw new McpAuthError(`MCP HTTP ${res.status}`);
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
  const rpc = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string; data?: { code?: string } };
  };
  if (rpc.error) {
    const errCode = rpc.error.data?.code ?? '';
    if (['FORBIDDEN_ROOM', 'FORBIDDEN_WORKSPACE', 'FORBIDDEN_SEAT', 'FORBIDDEN_ASSIGNMENT', 'TOKEN_ALREADY_USED', 'UNAUTHORIZED_SEAT', 'VENDOR_MISMATCH'].includes(errCode)) {
      throw new McpAuthError(rpc.error.message ?? errCode);
    }
    throw new Error(rpc.error.message ?? 'MCP tool error');
  }
  const rawText = rpc.result?.content?.[0]?.text ?? '{}';
  if (rpc.result?.isError) throw new Error(`MCP tool '${toolName}' failed`);
  try {
    return JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    throw new Error(`MCP tool '${toolName}' returned non-JSON payload`);
  }
}

export function isAssignmentActiveAndUnexpired(a: ActiveAssignmentView | null | undefined, expectedSeatId: string, nowMs = Date.now()): boolean {
  if (!a?.id || !a.phase || a.seatId !== expectedSeatId) return false;
  if (a.status && a.status !== 'active') return false;
  if (typeof a.leaseExpiresAt !== 'string' || !a.leaseExpiresAt.trim()) return false;
  const exp = Date.parse(a.leaseExpiresAt);
  return Number.isFinite(exp) && exp > nowMs;
}

export function isTurnViewStillValid(turnView: Record<string, unknown>, expected: TurnViewExpectation, nowMs = Date.now()): boolean {
  const turnAssignment = turnView.yourActiveAssignment as ActiveAssignmentView | null | undefined;
  const turnDraft = turnView.latestDraft as { draftHash?: string } | null | undefined;
  const statusMatches = turnView.status === expected.phase || (expected.kind === 'chair' && turnView.status === 'degraded');
  return !(
    turnView.paused === true ||
    !statusMatches ||
    Number(turnView.briefRevision) !== expected.briefRevision ||
    !isAssignmentActiveAndUnexpired(turnAssignment, expected.seatId, nowMs) ||
    turnAssignment?.id !== expected.assignmentId ||
    (expected.kind === 'critique' && turnDraft?.draftHash !== expected.targetDraftHash) ||
    (expected.kind === 'chair' && (turnDraft?.draftHash ?? null) !== expected.targetDraftHash)
  );
}

// Serialize only the short Hub write critical section per councilId (CLI turns run concurrently without lease starvation).
const councilPostLocks = new Map<string, Promise<void>>();

export async function withCouncilPostLock<T>(councilId: string, fn: () => Promise<T>): Promise<T> {
  const prev = councilPostLocks.get(councilId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => gate);
  councilPostLocks.set(councilId, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (councilPostLocks.get(councilId) === chained) {
      councilPostLocks.delete(councilId);
    }
  }
}

export async function runChairTurn(
  params: {
    job: RunnerJob; jobWorkspace: string; token: string; isEphemeral: boolean; view: Record<string, unknown>;
    activeAssignment: ActiveAssignmentView; phase: 'synthesizing' | 'revising'; liveBriefRevision: number; stagedAttachments: StagedAttachments;
  },
  deps: ChairTurnDeps,
): Promise<TurnOutcome> {
  const { job, jobWorkspace, token, isEphemeral, view, activeAssignment, phase, liveBriefRevision, stagedAttachments } = params;
  const execSeatCli = deps.runSeatCli ?? runSeatCli;
  const invokeHubMcp =
    deps.callHubMcp ??
    ((tok: string, toolName: string, args: Record<string, unknown>) =>
      callHubMcp(deps.hubHttpUrl, tok, toolName, args, deps.mcpTimeoutMs));
  const authFail = (err: McpAuthError, tok: string, eph: boolean, step: string): TurnOutcome =>
    eph ? { posted: false, detail: 'ephemeral turn token rejected/expired' } : { posted: false, pendingToken: true, failedToken: tok, detail: `token unusable ${step} (${err.message}); waiting for updated token` };
  const isDesign = view.category === 'ui_design';
  const latestDraft = (view.latestDraft as { draftHash?: string; version?: number; briefRevision?: number; markdown?: string; artifactHtml?: string; whatCouldChange?: string } | null) ?? null;
  const { authoritativeOwnerSteering, untrustedPeerDelta } = selectPromptDelta(Array.isArray(view.deltaSinceCursor) ? (view.deltaSinceCursor as DeltaItemView[]) : [], liveBriefRevision);
  const peerItems = untrustedPeerDelta.filter((i) => (i.kind === 'proposal' || i.kind === 'critique' || i.kind === 'answer') && typeof i.id === 'string' && i.id);
  const proposalIds = peerItems.filter((i) => i.kind === 'proposal').map((i) => String(i.id)).slice(0, 12);
  const recentOtherIds = peerItems.filter((i) => i.kind !== 'proposal').map((i) => String(i.id)).slice(-(24 - proposalIds.length));
  const openIds = [...proposalIds, ...recentOtherIds];
  let openedItems: Array<Record<string, unknown>> = [];
  if (openIds.length > 0) {
    try {
      const opened = await withCouncilPostLock(job.councilId, () => invokeHubMcp(token, 'council_open', { council_id: job.councilId, contribution_ids: openIds }));
      if (Array.isArray(opened.items)) openedItems = opened.items as Array<Record<string, unknown>>;
    } catch (err) {
      if (err instanceof McpAuthError) return authFail(err, token, isEphemeral, 'opening peer contributions');
      throw err;
    }
  }
  const openedById = new Map(openedItems.map((item) => [String(item.id ?? ''), item]));
  const peerContributions = untrustedPeerDelta.map((meta) => {
    const item = openedById.get(String(meta.id ?? ''));
    return item
      ? { id: item.id, authorLabel: meta.authorLabel ?? 'peer', kind: item.kind, round: meta.round, briefRevision: item.briefRevision, summary: meta.summary, body: item.body, ...(item.artifactHtml ? { artifactHtml: item.artifactHtml } : {}), ...(Array.isArray(item.findings) && item.findings.length > 0 ? { findings: item.findings } : {}), trustLevel: 'untrusted_peer_data' }
      : { ...meta, trustLevel: 'untrusted_peer_data' };
  });
  const openBlockingFindings = Array.isArray(view.openBlockingFindings) ? (view.openBlockingFindings as OpenBlockingFindingView[]) : [];
  const allowedFindingIds = new Set(openBlockingFindings.map((f) => f.id));
  const sanitizeDispositions = (disps: ParsedChairDisposition[]) => disps.filter((d) => allowedFindingIds.has(d.findingId));
  const expectedTurn: TurnViewExpectation = { seatId: job.seatId, phase, briefRevision: job.briefRevision, assignmentId: activeAssignment.id!, kind: 'chair', targetDraftHash: latestDraft?.draftHash ?? null };
  const beforeStart = async (waited: boolean) => {
    if (!isAssignmentActiveAndUnexpired(activeAssignment, job.seatId)) throw new SkipTurnError('skipped: assignment lease expired before CLI start');
    if (!waited) return;
    const { token: freshToken, isEphemeral: freshEphemeral } = deps.resolveJobToken(job, jobWorkspace);
    if (!freshToken) throw new PendingTokenError(`seat token removed while queued for '${job.seatId}'`);
    let preStartView: Record<string, unknown>;
    try {
      preStartView = await withCouncilPostLock(job.councilId, () => invokeHubMcp(freshToken, 'council_read', { council_id: job.councilId, since_cursor: Number(view.newCursor ?? 0) }));
    } catch (err) {
      if (err instanceof McpAuthError) {
        if (freshEphemeral) throw new SkipTurnError('ephemeral turn token rejected/expired');
        throw new PendingTokenError(`token unusable before queued Chair start (${err.message}); waiting for updated token`, freshToken);
      }
      throw err;
    }
    if (!isTurnViewStillValid(preStartView, expectedTurn)) throw new SkipTurnError('skipped queued Chair turn: paused/stale/expired/draft-shifted while waiting for auth lock');
  };
  const pendingHandoffs = Array.isArray(view.pendingHandoffs) ? view.pendingHandoffs : [];
  const chairCliKind = resolveCliKind(job.seatId, job.vendor);
  const turnOptions: RunnerTurnOptions = {
    allowWebGrounding: view.enableWebGrounding === true && view.dataClass !== 'confidential' && (chairCliKind === 'claude' || chairCliKind === 'codex'),
    thorough: view.deliberationDepth === 'thorough',
  };
  const basePrompt = { councilId: job.councilId, seatId: job.seatId, phase, briefRevision: job.briefRevision, title: String(view.title ?? ''), category: String(view.category ?? 'general'), pinnedBrief: view.pinnedBrief, authoritativeOwnerSteering, peerContributions, latestDraft, openBlockingFindings, ...(pendingHandoffs.length > 0 ? { pendingHandoffs } : {}), stagedAttachments, turnOptions };
  let chairDraft: ParsedChairDraft;
  const chairExecOptions: SeatCliExecOptions = {
    workspaceId: jobWorkspace, codexModel: deps.codexModel, ollamaModel: deps.ollamaModel, ollamaHost: deps.ollamaHost,
    jobTimeoutMs: deps.jobTimeoutMs, hasExplicitTimeoutEnv: deps.hasExplicitTimeoutEnv,
    leaseExpiresAt: activeAssignment.leaseExpiresAt, beforeStart, stagedAttachments, turnOptions,
  };
  try {
    const raw = await execSeatCli(job.seatId, job.vendor, job.modelId, buildChairPrompt(basePrompt), chairExecOptions);
    chairDraft = parseChairDraftOutput(raw, { briefRevision: job.briefRevision, isDesign });
    chairDraft.dispositions = sanitizeDispositions(chairDraft.dispositions);
    const missingIds = findMissingBlockingFindingIds(openBlockingFindings, chairDraft.dispositions);
    if (missingIds.length > 0) {
      const repairRaw = await execSeatCli(job.seatId, job.vendor, job.modelId, buildChairPrompt({ ...basePrompt, missingRequiredFindingIds: missingIds }), chairExecOptions);
      chairDraft = parseChairDraftOutput(repairRaw, { briefRevision: job.briefRevision, isDesign });
      chairDraft.dispositions = sanitizeDispositions(chairDraft.dispositions);
      const stillMissing = findMissingBlockingFindingIds(openBlockingFindings, chairDraft.dispositions);
      if (stillMissing.length > 0) throw new Error(`Local runner Chair omitted required P0/P1 dispositions after repair retry: ${stillMissing.join(', ')}`);
    }
  } catch (err) {
    if (err instanceof SkipTurnError) return { posted: false, detail: err.message };
    if (err instanceof PendingTokenError) return { posted: false, pendingToken: true, failedToken: err.failedToken, detail: err.message };
    throw err;
  }
  return withCouncilPostLock(job.councilId, async () => {
    const { token: postToken, isEphemeral: postEphemeral } = deps.resolveJobToken(job, jobWorkspace);
    if (!postToken) return { posted: false, pendingToken: true, detail: `seat token removed before Chair publish for '${job.seatId}'; waiting for updated token` };
    try {
      const prePostView = await invokeHubMcp(postToken, 'council_read', { council_id: job.councilId, since_cursor: Number(view.newCursor ?? 0) });
      if (!isTurnViewStillValid(prePostView, expectedTurn)) return { posted: false, detail: 'aborted paused/stale/expired/draft-shifted Chair submission before publish' };
      await invokeHubMcp(postToken, 'council_propose_draft', {
        council_id: job.councilId, assignment_id: activeAssignment.id, expected_brief_revision: job.briefRevision, expected_draft_hash: latestDraft?.draftHash ?? null,
        markdown: chairDraft.markdown, ...(chairDraft.artifactHtml ? { artifact_html: chairDraft.artifactHtml } : {}),
        what_could_change: chairDraft.whatCouldChange, version_note: chairDraft.versionNote, dispositions: chairDraft.dispositions,
        ...(chairDraft.gateOutcomeHint ? { gate_outcome_hint: chairDraft.gateOutcomeHint } : {}),
        ...(latestDraft && Number(latestDraft.briefRevision) === job.briefRevision ? { open_critique_round: false } : {}),
      });
      return { posted: true, detail: `proposed chair draft (${phase})` };
    } catch (err) {
      if (err instanceof McpAuthError) return authFail(err, postToken, postEphemeral, 'during Chair draft publish');
      throw err;
    }
  });
}
