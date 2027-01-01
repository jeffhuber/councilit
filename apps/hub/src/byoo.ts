import {
  buildEvidenceManifest,
  getAssuranceSummary,
  getCouncilSpentUsd,
  getOllamaModelFamily,
  HOSTED_DEFAULT_MODELS,
  HOSTED_DEFAULT_XAI_MODEL,
  isConcreteOllamaFamily,
  isContributionVendorVerified,
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
  normalizeVendor,
  ProtocolError,
  resolveAttachmentTier,
  type AssuranceLevel,
  type Council,
  type CreateCouncilInput,
  type HostedSeatVendor,
  type ModelVendor,
  type SeatConfig,
  type SeatLimitation,
} from '@councilit/shared';
import type { ChairTokenReadiness } from './store.js';
import type { RunnerStatus } from './wakes.js';

export type AutonomousPanelPreset = 'auto' | 'runner_cli' | 'hosted_cloud' | 'offline_ollama' | 'manual';
export type ResolvedPanelPreset = Exclude<AutonomousPanelPreset, 'auto'>;

export type BlockerCode =
  | 'NONE'
  | 'AUTH_REQUIRED'
  | 'TOKEN_ROOM_MISMATCH'
  | 'SEAT_NOT_GRANTED'
  | 'CHAIR_SCOPE_MISSING'
  | 'VENDOR_ATTESTATION_REQUIRED'
  | 'ASSIGNMENT_EXPIRED'
  | 'WAKE_UNACKNOWLEDGED'
  | 'RUNNER_OFFLINE'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROPOSER_QUORUM_FAILED'
  | 'BUDGET_EXCEEDED';

export interface BudgetShortfallDiagnostics {
  seatId: string;
  spentUsd: number;
  requiredReservationUsd: number;
  budgetCapUsd: number;
  remainingHeadroomUsd: number;
  shortfallUsd: number;
  recommendedBudgetCapUsd: number;
  exceedsHardMaxCap: boolean;
}

export interface WorkspaceRuntimeCapabilities {
  runner: RunnerStatus;
  hostedProviders: Record<ModelVendor, boolean>;
  xaiConfigured?: boolean;
  xaiAutoEnabled?: boolean;
  xaiModel?: string;
  hasDevinWebhook: boolean;
}

export interface ChairReadinessReport {
  seatId: string;
  wakeMode: SeatConfig['wakeMode'];
  ready: boolean;
  blockerCode: BlockerCode;
  tokenStatus?: ChairTokenReadiness;
  detail: string;
  remediation?: string;
}

export interface ResolvedPanelPlan {
  panelResolved: ResolvedPanelPreset;
  chairSeatId: string;
  seats: CreateCouncilInput['seats'];
}

function getDistinctOllamaModels(models: string[]): Array<{ family: string; modelId: string }> {
  const seen = new Set<string>();
  const out: Array<{ family: string; modelId: string }> = [];
  for (const raw of models) {
    const modelId = raw.trim();
    const family = getOllamaModelFamily(modelId);
    if (!isConcreteOllamaFamily(family) || seen.has(family)) continue;
    seen.add(family);
    out.push({ family, modelId });
  }
  return out;
}

function firstHostedVendor(providers: Record<ModelVendor, boolean>): ModelVendor | null {
  return (['anthropic', 'openai', 'google'] as const).find((v) => providers[v]) ?? null;
}

function replaceChairSeat(
  seats: CreateCouncilInput['seats'],
  newChair: CreateCouncilInput['seats'][number],
): CreateCouncilInput['seats'] {
  const withoutOldChair = seats.filter((s) => s.role !== 'chair');
  const existingIdx = withoutOldChair.findIndex((s) => s.seatId === newChair.seatId);
  if (existingIdx >= 0) {
    return withoutOldChair.map((s, i) => (i === existingIdx ? { ...s, role: 'chair' as const } : s));
  }
  return [newChair, ...withoutOldChair];
}

export function resolveAutonomousPanelAndChair(params: {
  panel?: AutonomousPanelPreset;
  chair?: string;
  allowPaidCloudSeats: boolean;
  capabilities: WorkspaceRuntimeCapabilities;
}): ResolvedPanelPlan {
  const requestedPanel: AutonomousPanelPreset = params.panel ?? 'auto';
  const requestedChair = params.chair?.trim() || 'auto';
  const { runner, hostedProviders, hasDevinWebhook } = params.capabilities;
  const rc = runner.online ? runner.capabilities : null;

  const cliSeats: Array<{ seatId: string; chairId: string; displayName: string; vendor: ModelVendor }> = [
    ...(rc?.claude ? [{ seatId: 'claude-code', chairId: 'claude-chair', displayName: 'Claude Code', vendor: 'anthropic' as const }] : []),
    ...(rc?.codex ? [{ seatId: 'codex', chairId: 'codex-chair', displayName: 'Codex CLI', vendor: 'openai' as const }] : []),
    ...(rc?.agy ? [{ seatId: 'antigravity', chairId: 'antigravity-chair', displayName: 'Antigravity CLI', vendor: 'google' as const }] : []),
  ];
  const ollamaFamilies = rc?.ollama ? getDistinctOllamaModels(rc.ollamaModels) : [];
  const configuredHosted: HostedSeatVendor[] = [
    ...(['anthropic', 'openai', 'google'] as const).filter((v) => hostedProviders[v]),
    ...(params.capabilities.xaiAutoEnabled ? (['xai'] as const) : []),
  ];

  // Strict 'auto' order: runner_cli -> offline_ollama -> hosted_cloud (ONLY when allowPaidCloudSeats) -> manual fail-closed
  const panelResolved: ResolvedPanelPreset =
    requestedPanel !== 'auto'
      ? requestedPanel
      : cliSeats.length >= 2
        ? 'runner_cli'
        : ollamaFamilies.length >= 2
          ? 'offline_ollama'
          : params.allowPaidCloudSeats && configuredHosted.length >= 2
            ? 'hosted_cloud'
            : 'manual';

  let seats: CreateCouncilInput['seats'];
  let chairSeatId: string;

  if (panelResolved === 'runner_cli') {
    if (!runner.online || cliSeats.length < 2) {
      throw new ProtocolError('RUNNER_OFFLINE', 'runner_cli panel requires an online local runner with at least 2 subscription CLIs.');
    }
    const lead = cliSeats[0];
    seats = [
      { seatId: lead.chairId, displayName: `${lead.displayName} (Chair)`, vendor: lead.vendor, vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 },
      ...cliSeats.map((s) => ({ seatId: s.seatId, displayName: s.displayName, vendor: s.vendor, vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'push_runner' as const, role: 'proposer' as const, leaseSeconds: 600 })),
    ];
    chairSeatId = lead.chairId;
  } else if (panelResolved === 'offline_ollama') {
    if (!runner.online || !rc?.ollama || ollamaFamilies.length < 2) {
      throw new ProtocolError('PROVIDER_UNAVAILABLE', 'Offline Ollama panel requires an online runner with at least 2 distinct model families.');
    }
    const chosen = ollamaFamilies.slice(0, 3);
    const chairPick = chosen.length >= 3 ? chosen[2] : chosen[0];
    const proposers = chosen.length >= 3 ? chosen.slice(0, 2) : chosen;
    seats = [
      { seatId: 'ollama-chair', displayName: `Ollama Chair (${chairPick.modelId})`, vendor: 'ollama', vendorVerified: true, modelId: chairPick.modelId, wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 },
      ...proposers.map((p) => ({ seatId: `ollama-${p.family}`, displayName: `Ollama (${p.modelId})`, vendor: 'ollama', vendorVerified: true, modelId: p.modelId, wakeMode: 'push_runner' as const, role: 'proposer' as const, leaseSeconds: 600 })),
    ];
    chairSeatId = 'ollama-chair';
  } else if (panelResolved === 'hosted_cloud') {
    if (!params.allowPaidCloudSeats) {
      throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'hosted_cloud panel requires explicit allowPaidCloudSeats=true (zero silent paid spillover).');
    }
    if (configuredHosted.length < 2) {
      throw new ProtocolError('PROVIDER_UNAVAILABLE', 'hosted_cloud panel requires at least 2 configured cloud providers for cross-vendor quorum.');
    }
    const chairVendor = firstHostedVendor(hostedProviders) ?? (params.capabilities.xaiAutoEnabled ? 'xai' : null)!;
    const xaiModel = params.capabilities.xaiModel || HOSTED_DEFAULT_XAI_MODEL;
    const meta: Record<HostedSeatVendor, { seatId: string; name: string; modelId: string }> = {
      anthropic: { seatId: 'claude-cloud', name: 'Claude (Cloud)', modelId: HOSTED_DEFAULT_MODELS.anthropic },
      openai: { seatId: 'openai-cloud', name: 'OpenAI (Cloud)', modelId: HOSTED_DEFAULT_MODELS.openai },
      google: { seatId: 'gemini-cloud', name: 'Gemini (Cloud)', modelId: HOSTED_DEFAULT_MODELS.google },
      xai: { seatId: 'grok-cloud', name: 'Grok (xAI)', modelId: xaiModel },
    };
    seats = [
      { seatId: 'hub-chair', displayName: 'Built-in Hub Chair', vendor: chairVendor, vendorVerified: true, modelId: meta[chairVendor].modelId, wakeMode: 'byok_api', role: 'chair', leaseSeconds: 600 },
      ...configuredHosted.map((v) => ({ seatId: meta[v].seatId, displayName: meta[v].name, vendor: v, vendorVerified: true, modelId: meta[v].modelId, wakeMode: 'byok_api' as const, role: 'proposer' as const, leaseSeconds: 600 })),
    ];
    chairSeatId = 'hub-chair';
  } else {
    const defaultChair = hasDevinWebhook
      ? { seatId: 'devin-council-bot', displayName: 'Devin Orchestrator', vendor: 'cognition', vendorVerified: true, modelId: 'devin-bot', wakeMode: 'push_devin_api' as const, role: 'chair' as const, leaseSeconds: 900 }
      : { seatId: 'manual-chair', displayName: 'Chair (Manual)', vendor: 'custom', vendorVerified: false, modelId: 'vendor-managed', wakeMode: 'manual' as const, role: 'chair' as const, leaseSeconds: 900 };
    seats = [
      defaultChair,
      { seatId: 'claude', displayName: 'Claude', vendor: 'anthropic', vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'chatgpt', displayName: 'ChatGPT', vendor: 'openai', vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'antigravity', displayName: 'Antigravity', vendor: 'google', vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
    ];
    chairSeatId = defaultChair.seatId;
  }

  if (requestedChair !== 'auto' && requestedChair !== chairSeatId) {
    const built = buildChairSeatForSelector({
      chair: requestedChair,
      allowPaidCloudSeats: params.allowPaidCloudSeats,
      capabilities: params.capabilities,
    });
    seats = replaceChairSeat(seats, built);
    chairSeatId = built.seatId;
  }

  return { panelResolved, chairSeatId, seats };
}

export function buildChairSeatForSelector(params: {
  chair: string;
  allowPaidCloudSeats: boolean;
  capabilities: WorkspaceRuntimeCapabilities;
}): CreateCouncilInput['seats'][number] {
  const requestedChair = params.chair.trim();
  if (!requestedChair || requestedChair === 'auto') {
    throw new ProtocolError('INVALID_INPUT', 'chair selector must be hub-chair, runner_cli, ollama, or an explicit seat ID.');
  }
  const { runner, hostedProviders, hasDevinWebhook } = params.capabilities;
  const rc = runner.online ? runner.capabilities : null;
  const cliSeats: Array<{ seatId: string; chairId: string; displayName: string; vendor: ModelVendor }> = [
    ...(rc?.claude ? [{ seatId: 'claude-code', chairId: 'claude-chair', displayName: 'Claude Code', vendor: 'anthropic' as const }] : []),
    ...(rc?.codex ? [{ seatId: 'codex', chairId: 'codex-chair', displayName: 'Codex CLI', vendor: 'openai' as const }] : []),
    ...(rc?.agy ? [{ seatId: 'antigravity', chairId: 'antigravity-chair', displayName: 'Antigravity CLI', vendor: 'google' as const }] : []),
  ];
  const ollamaFamilies = rc?.ollama ? getDistinctOllamaModels(rc.ollamaModels) : [];

  if (requestedChair === 'hub-chair') {
    if (!params.allowPaidCloudSeats) throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'chair="hub-chair" requires explicit allowPaidCloudSeats=true.');
    const chairVendor: HostedSeatVendor | null = firstHostedVendor(hostedProviders) ?? (params.capabilities.xaiAutoEnabled || params.capabilities.xaiConfigured ? 'xai' : null);
    if (!chairVendor) throw new ProtocolError('PROVIDER_UNAVAILABLE', 'No hosted cloud provider configured for hub-chair.');
    const chairModelId = chairVendor === 'xai' ? (params.capabilities.xaiModel || HOSTED_DEFAULT_XAI_MODEL) : HOSTED_DEFAULT_MODELS[chairVendor];
    return { seatId: 'hub-chair', displayName: 'Built-in Hub Chair', vendor: chairVendor, vendorVerified: true, modelId: chairModelId, wakeMode: 'byok_api', role: 'chair', leaseSeconds: 600 };
  }
  if (requestedChair === 'runner_cli') {
    if (!runner.online || cliSeats.length === 0) throw new ProtocolError('RUNNER_OFFLINE', 'chair="runner_cli" requires an online runner with a subscription CLI.');
    const pick = cliSeats[0];
    return { seatId: pick.chairId, displayName: `${pick.displayName} (Chair)`, vendor: pick.vendor, vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 };
  }
  if (requestedChair === 'ollama') {
    if (!runner.online || !rc?.ollama || ollamaFamilies.length === 0) throw new ProtocolError('PROVIDER_UNAVAILABLE', 'chair="ollama" requires an online runner with at least one local Ollama model.');
    const pick = ollamaFamilies[0];
    return { seatId: 'ollama-chair', displayName: `Ollama Chair (${pick.modelId})`, vendor: 'ollama', vendorVerified: true, modelId: pick.modelId, wakeMode: 'push_runner', role: 'chair', leaseSeconds: 900 };
  }
  const isDevin = requestedChair === 'devin-council-bot';
  return {
    seatId: requestedChair, displayName: isDevin ? 'Devin Orchestrator' : requestedChair,
    vendor: isDevin ? 'cognition' : 'custom', vendorVerified: isDevin, modelId: isDevin ? 'devin-bot' : 'vendor-managed',
    wakeMode: isDevin && hasDevinWebhook ? 'push_devin_api' : 'manual', role: 'chair', leaseSeconds: 900,
  };
}

function hasRunnerCapabilityForSeat(seat: SeatConfig, rc: NonNullable<RunnerStatus['capabilities']>): boolean {
  const v = normalizeVendor(seat.vendor);
  if (v === 'anthropic') return Boolean(rc.claude);
  if (v === 'openai') return Boolean(rc.codex);
  if (v === 'google') return Boolean(rc.agy);
  if (v === 'ollama') return Boolean(rc.ollama && getDistinctOllamaModels(rc.ollamaModels).length > 0);
  return false;
}

export function assessChairReadiness(params: {
  chairSeat: SeatConfig;
  allowPaidCloudSeats: boolean;
  capabilities: WorkspaceRuntimeCapabilities;
  tokenStatus?: ChairTokenReadiness;
}): ChairReadinessReport {
  const { chairSeat, allowPaidCloudSeats, capabilities, tokenStatus } = params;
  if (chairSeat.wakeMode === 'byok_api') {
    if (!allowPaidCloudSeats) {
      return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false, blockerCode: 'PROVIDER_UNAVAILABLE', detail: `Chair '${chairSeat.seatId}' uses hosted cloud APIs but allowPaidCloudSeats is false.`, remediation: 'Enable allowPaidCloudSeats=true or switch to a runner/manual Chair.' };
    }
    const normChairVendor = chairSeat.vendor.trim().toLowerCase();
    const vendorReady =
      normChairVendor === 'xai' || normChairVendor === 'x-ai' || normChairVendor === 'grok'
        ? Boolean(capabilities.xaiConfigured)
        : Boolean(capabilities.hostedProviders[normChairVendor as ModelVendor]);
    if (!vendorReady) {
      return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false, blockerCode: 'PROVIDER_UNAVAILABLE', detail: `Hosted provider '${chairSeat.vendor}' is not configured on this Hub.`, remediation: 'Configure a provider or gateway key on the Hub, or switch Chair.' };
    }
    return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: true, blockerCode: 'NONE', detail: 'Built-in hosted cloud Chair is ready.' };
  }
  if (chairSeat.wakeMode === 'push_runner') {
    if (!capabilities.runner.online || !capabilities.runner.capabilities) {
      return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false, blockerCode: 'RUNNER_OFFLINE', detail: `Local runner is offline; Chair '${chairSeat.seatId}' cannot execute.`, remediation: 'Start/pair the local runner or switch Chair to hub-chair (with allowPaidCloudSeats=true).' };
    }
    if (!hasRunnerCapabilityForSeat(chairSeat, capabilities.runner.capabilities)) {
      return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false, blockerCode: 'PROVIDER_UNAVAILABLE', detail: `Paired runner is online but does not advertise '${chairSeat.vendor}' capability for Chair '${chairSeat.seatId}'.`, remediation: 'Install/enable the required CLI or Ollama model on the runner, or switch Chair.' };
    }
    return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: true, blockerCode: 'NONE', detail: 'Paired local runner Chair is online with ephemeral per-turn tokens.' };
  }
  if (tokenStatus === 'workspace_chair_active' || tokenStatus === 'room_scoped_chair_active') {
    return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: true, blockerCode: 'NONE', tokenStatus, detail: `Chair '${chairSeat.seatId}' has an active ${tokenStatus === 'workspace_chair_active' ? 'workspace' : 'room'}-scoped council:chair token.` };
  }
  if (tokenStatus === 'room_scoped_other_only') {
    return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false, blockerCode: 'TOKEN_ROOM_MISMATCH', tokenStatus, detail: `Chair '${chairSeat.seatId}' only has a room-scoped token bound to another council and will be refused access.`, remediation: `Issue a workspace-scoped council:chair token (councilId=null) for '${chairSeat.seatId}' or switch Chair.` };
  }
  if (tokenStatus === 'vendor_unverified_only') {
    return { seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false, blockerCode: 'VENDOR_ATTESTATION_REQUIRED', tokenStatus, detail: `Chair '${chairSeat.seatId}' token lacks matching vendor attestation for '${chairSeat.vendor}'.`, remediation: `Re-issue a vendor-verified council:chair token for '${chairSeat.seatId}' (${chairSeat.vendor}).` };
  }
  return {
    seatId: chairSeat.seatId, wakeMode: chairSeat.wakeMode, ready: false,
    blockerCode: chairSeat.wakeMode === 'manual' ? 'CHAIR_SCOPE_MISSING' : 'AUTH_REQUIRED',
    tokenStatus: tokenStatus ?? 'missing',
    detail: `No active council:chair token found for '${chairSeat.seatId}' in this workspace.`,
    remediation: `Provision a workspace-scoped council:chair token for '${chairSeat.seatId}', or select an autonomous Hub/runner Chair.`,
  };
}

export interface CouncilBlockerDiagnosis {
  blockerCode: BlockerCode;
  detail: string;
  remediation?: string;
  budgetShortfall?: BudgetShortfallDiagnostics;
}

const BUDGET_EXCEEDED_TRACE_RE =
  /budget cap exceeded \(\$([0-9]+(?:\.[0-9]+)?) spent \+ \$([0-9]+(?:\.[0-9]+)?) est > \$([0-9]+(?:\.[0-9]+)?) cap\)/i;

function roundUsd6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function detectSeatBudgetShortfall(
  council: Council,
  seatId: string,
  sinceIso?: string,
): BudgetShortfallDiagnostics | null {
  const spentUsd = roundUsd6(getCouncilSpentUsd(council));
  const budgetCapUsd = Math.min(council.budgetCapUsd ?? 0, MAX_HOSTED_CLOUD_BUDGET_CAP_USD);
  const outstandingReservedUsd = computeOutstandingReservedUsd(council);
  const remainingHeadroomUsd = Math.max(0, roundUsd6(budgetCapUsd - spentUsd - outstandingReservedUsd));
  const trace = council.handoffTrace
    .filter(
      (t) =>
        t.seatId === seatId &&
        t.stage === 'skipped' &&
        (!sinceIso || t.createdAt >= sinceIso) &&
        BUDGET_EXCEEDED_TRACE_RE.test(t.detail),
    )
    .at(-1);
  if (!trace) return null;
  const match = BUDGET_EXCEEDED_TRACE_RE.exec(trace.detail);
  if (!match) return null;
  const traceSpentUsd = Number.parseFloat(match[1]!);
  // Trace est already includes any reservations active at claim time; do not add outstandingReservedUsd a second time.
  const requiredReservationUsd = roundUsd6(Number.parseFloat(match[2]!));
  const traceCapUsd = Number.parseFloat(match[3]!);
  if (!Number.isFinite(requiredReservationUsd) || requiredReservationUsd <= 0) return null;
  const availableBeforeTraceEst = Math.max(0, roundUsd6(budgetCapUsd - spentUsd));
  const rawShortfallUsd = roundUsd6(requiredReservationUsd - availableBeforeTraceEst);
  // Account for 4-decimal rounding in trace logs when cap has not been raised above the failed cap.
  const stillBlockedAfterRounding =
    Number.isFinite(traceCapUsd) &&
    Number.isFinite(traceSpentUsd) &&
    budgetCapUsd <= traceCapUsd + 1e-9 &&
    spentUsd + 0.0001 >= traceSpentUsd &&
    rawShortfallUsd > -0.0002;
  if (rawShortfallUsd <= 1e-9 && !stillBlockedAfterRounding) return null;
  const shortfallUsd = Math.max(0.0001, rawShortfallUsd);
  const neededCap = spentUsd + requiredReservationUsd;
  const exceedsHardMaxCap = neededCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD + 1e-9;
  const recommendedBudgetCapUsd = Math.min(
    MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
    Math.ceil(Math.max(neededCap, budgetCapUsd + shortfallUsd) * 100) / 100,
  );
  return {
    seatId,
    spentUsd,
    requiredReservationUsd,
    budgetCapUsd,
    remainingHeadroomUsd,
    shortfallUsd,
    recommendedBudgetCapUsd,
    exceedsHardMaxCap,
  };
}

export function diagnoseCouncilBlocker(params: {
  council: Council;
  capabilities: WorkspaceRuntimeCapabilities;
  chairTokenStatus?: ChairTokenReadiness;
}): CouncilBlockerDiagnosis {
  const { council, capabilities, chairTokenStatus } = params;
  if (council.status === 'accepted' || council.status === 'ready_to_accept' || council.status === 'killed') {
    return { blockerCode: 'NONE', detail: `Council is ${council.status}.` };
  }
  if (council.paused) {
    return { blockerCode: 'NONE', detail: 'Council is paused by owner.' };
  }
  const chairSeat = council.seats.find((s) => s.seatId === council.chairSeatId);
  if (!chairSeat) {
    return { blockerCode: 'SEAT_NOT_GRANTED', detail: `Chair seat '${council.chairSeatId}' is not seated on this council.` };
  }
  const readiness = assessChairReadiness({
    chairSeat,
    allowPaidCloudSeats: Boolean(council.allowPaidCloudSeats),
    capabilities,
    tokenStatus: chairTokenStatus,
  });
  const latestChairAsgn = council.assignments
    .filter((a) => a.seatId === council.chairSeatId && a.briefRevision === council.briefRevision && (a.phase === 'synthesizing' || a.phase === 'revising'))
    .at(-1);
  if (latestChairAsgn && (latestChairAsgn.status === 'active' || latestChairAsgn.status === 'timed_out')) {
    const shortfall = detectSeatBudgetShortfall(council, council.chairSeatId, latestChairAsgn.createdAt);
    if (shortfall) {
      const remediation = shortfall.exceedsHardMaxCap
        ? `Chair reservation ($${shortfall.requiredReservationUsd.toFixed(2)}) plus current spend ($${shortfall.spentUsd.toFixed(2)}) exceeds the $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)} hard cap. Switch Chair via council_recover(action="reassign_chair", chair="runner_cli") without restarting Round 1.`
        : `Raise council budget cap by at least $${shortfall.shortfallUsd.toFixed(2)} via council_recover(action="retry_assignment", budget_cap_usd=${shortfall.recommendedBudgetCapUsd.toFixed(2)}, expected_brief_revision=${council.briefRevision}), or switch Chair via council_recover(action="reassign_chair").`;
      return {
        blockerCode: 'BUDGET_EXCEEDED',
        detail: `Chair '${council.chairSeatId}' blocked by budget admission: requires $${shortfall.requiredReservationUsd.toFixed(4)} worst-case reservation, but only $${shortfall.remainingHeadroomUsd.toFixed(4)} remains ($${shortfall.spentUsd.toFixed(4)} spent of $${shortfall.budgetCapUsd.toFixed(2)} cap; shortfall $${shortfall.shortfallUsd.toFixed(4)}).`,
        remediation,
        budgetShortfall: shortfall,
      };
    }
  }
  if (latestChairAsgn?.status === 'timed_out') {
    if (!readiness.ready) {
      return { blockerCode: readiness.blockerCode, detail: `${readiness.detail} Chair lease also expired.`, remediation: readiness.remediation };
    }
    const attemptTraces = council.handoffTrace.filter((t) => t.seatId === council.chairSeatId && t.createdAt >= latestChairAsgn.createdAt);
    const chairRead = attemptTraces.some((t) => t.stage === 'read' || t.stage === 'replied');
    const wakeDelivered = attemptTraces.some(
      (t) =>
        t.stage === 'wake_sent' &&
        /\b(?:http\s+2\d\d|delivered|dispatched|pushed)\b/i.test(t.detail) &&
        !/\b(?:fail(?:ed)?|error|skip(?:ped)?|http\s+[45]\d\d)\b/i.test(t.detail),
    );
    if (wakeDelivered && !chairRead) {
      return {
        blockerCode: 'WAKE_UNACKNOWLEDGED',
        detail: `Wake delivered to '${council.chairSeatId}', but Chair never read the brief before lease expiry.`,
        remediation: 'Verify Chair authentication and retry the Chair assignment, or switch Chair.',
      };
    }
    return {
      blockerCode: 'ASSIGNMENT_EXPIRED',
      detail: `Chair '${council.chairSeatId}' lease expired before submitting a draft.`,
      remediation: 'Retry the Chair assignment or switch Chair without restarting Round 1.',
    };
  }
  if (!readiness.ready) {
    return { blockerCode: readiness.blockerCode, detail: readiness.detail, remediation: readiness.remediation };
  }
  if (council.status === 'degraded' && council.drafts.length === 0) {
    const r1AssignedIds = new Set(
      council.assignments
        .filter((a) => a.phase === 'round1_blind' && a.briefRevision === council.briefRevision)
        .map((a) => a.seatId),
    );
    const hasUnsealed = council.contributions.some(
      (c) => c.kind === 'proposal' && !c.stale && c.provenance !== 'relayed_by_orchestrator' && c.briefRevision === council.briefRevision && !c.sealed,
    );
    const proposers = council.seats.filter((s) => s.seatId !== council.chairSeatId && r1AssignedIds.has(s.seatId));
    const sealedSeats = new Set(
      council.contributions
        .filter((c) => c.kind === 'proposal' && !c.stale && c.sealed && c.provenance !== 'relayed_by_orchestrator' && c.briefRevision === council.briefRevision)
        .map((c) => c.seatId),
    );
    const failedSeats = proposers.filter((s) => !sealedSeats.has(s.seatId)).map((s) => s.seatId);
    if (!hasUnsealed && failedSeats.length > 0) {
      const proposerShortfalls = failedSeats
        .map((sid) => {
          const asgn = council.assignments.filter((a) => a.seatId === sid && a.phase === 'round1_blind' && a.briefRevision === council.briefRevision).at(-1);
          return detectSeatBudgetShortfall(council, sid, asgn?.createdAt);
        })
        .filter((s): s is BudgetShortfallDiagnostics => Boolean(s))
        .sort((a, b) => b.requiredReservationUsd - a.requiredReservationUsd);
      const proposerShortfall = proposerShortfalls[0];
      return {
        blockerCode: 'PROPOSER_QUORUM_FAILED',
        detail: `Blind Round 1 degraded with ${sealedSeats.size}/${council.quorumCount} required proposal(s) sealed; missing/failed proposer(s): ${failedSeats.join(', ')}.`,
        remediation: proposerShortfall
          ? proposerShortfall.exceedsHardMaxCap
            ? `Failed proposer '${proposerShortfall.seatId}' exceeds the $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)} hard cap ($${proposerShortfall.spentUsd.toFixed(2)} spent + $${proposerShortfall.requiredReservationUsd.toFixed(2)} est); force-unseal via council_unseal or run with local runner seats.`
            : `Retry failed proposer(s) via council_recover(action="retry_proposers", budget_cap_usd=${proposerShortfall.recommendedBudgetCapUsd.toFixed(2)}) without losing sealed proposals, or force-unseal via council_unseal.`
          : `Retry failed proposer(s) via council_recover(action="retry_proposers") without losing sealed proposals, or force-unseal via council_unseal.`,
        ...(proposerShortfall ? { budgetShortfall: proposerShortfall } : {}),
      };
    }
  }
  return council.status === 'degraded'
    ? { blockerCode: 'NONE', detail: 'Council is degraded (insufficient verified quorum or incomplete critique).', remediation: 'Review diagnostics, recover via council_recover, or accept as degraded.' }
    : { blockerCode: 'NONE', detail: `Council is actively progressing in '${council.status}'.` };
}

export interface DecisionReference {
  councilId: string;
  draftHash: string;
  briefRevision: number;
  draftVersion: number;
  acceptedAt: string;
  scope: 'text_only_no_external_action';
}

export interface CritiqueVerificationSummary {
  required: boolean;
  requiredCount: number;
  completedCount: number;
  requiredCritics: string[];
  completedCritics: string[];
  missingCritics: string[];
  verifiedCriticVendors: string[];
  allParticipatingVendorsCritiqued: boolean;
  resolvedBlockingFindings: number;
  openBlockingFindings: number;
}

export interface SeatEvidenceCoverage {
  manifestRevision: number | null;
  deliveredDirectly: string[];
  deliveredViaContactSheet: string[];
  deliveredAsExtractedText: string[];
  omitted: string[];
  citedIds: string[];
  missingRequired: string[];
}

export interface EvidenceVerificationSummary {
  manifestRevision: number;
  totalFiles: number;
  requiredFiles: number;
  truncatedFiles: string[];
  failedFiles: string[];
  requiredEvidenceDeliveredToAll: boolean;
  missingRequiredEvidence: string[];
  coverageBySeat: Record<string, SeatEvidenceCoverage>;
  seatLimitations: Record<string, SeatLimitation[]>;
}

export interface CouncilSpendDiagnostics {
  spentUsd: number;
  budgetCapUsd: number;
  outstandingReservedUsd: number;
  remainingHeadroomUsd: number;
}

export interface ProposerSeatStatus {
  seatId: string;
  vendor: string;
  modelId: string;
  status: 'sealed' | 'submitted' | 'active' | 'failed' | 'timed_out' | 'pending';
  costUsd: number;
  lastError?: string;
}

export interface ProposerProgressSummary {
  totalProposers: number;
  quorumRequired: number;
  sealedCount: number;
  activeCount: number;
  failedOrTimedOutCount: number;
  seats: ProposerSeatStatus[];
}

function computeOutstandingReservedUsd(council: Council): number {
  const pendingByKey = new Map<string, number[]>();
  for (const t of council.handoffTrace) {
    if (t.detail.startsWith('hosted_release:')) {
      pendingByKey.delete(t.detail.slice('hosted_release:'.length));
      continue;
    }
    if (t.detail.startsWith('hosted_pause_release:')) {
      const key = t.detail.slice('hosted_pause_release:'.length);
      const list = pendingByKey.get(key);
      if (list && list.length > 0) list.shift();
      continue;
    }
    if (t.detail.startsWith('hosted_claim:')) {
      const idx = t.detail.indexOf('|reserve=');
      const key = idx === -1 ? t.detail : t.detail.slice(0, idx);
      const parsed = idx === -1 ? 0 : Number.parseFloat(t.detail.slice(idx + '|reserve='.length));
      const list = pendingByKey.get(key) ?? [];
      list.push(Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
      pendingByKey.set(key, list);
    }
  }
  let total = 0;
  for (const list of pendingByKey.values()) for (const v of list) total += v;
  return Math.round(total * 1_000_000) / 1_000_000;
}

export interface CouncilCompletionContract {
  councilId: string;
  briefRevision: number;
  phase: Council['status'];
  chairSeatId: string;
  blockerCode: BlockerCode;
  blockerDetail: string;
  blockerRemediation?: string;
  budgetShortfall?: BudgetShortfallDiagnostics;
  assuranceLevel: AssuranceLevel;
  draftReady: boolean;
  protocolComplete: boolean;
  verifiedVendorCount: number;
  unverifiedContributionCount: number;
  relayedContributionCount: number;
  quorumMet: boolean;
  latestDraftHash: string | null;
  openBlockingFindingsCount: number;
  openOwnerQuestionsCount: number;
  handoffCount: number;
  spend?: CouncilSpendDiagnostics;
  proposerProgress?: ProposerProgressSummary;
  critiqueVerification: CritiqueVerificationSummary;
  evidenceVerification: EvidenceVerificationSummary;
  terminal: boolean;
  recommendedNextAction: string;
  warRoomUrl: string;
  decisionRef: DecisionReference | null;
}

export function buildDecisionRef(council: Council): DecisionReference | null {
  if (!council.accepted) return null;
  return {
    councilId: council.id,
    draftHash: council.accepted.draftHash,
    briefRevision: council.briefRevision,
    draftVersion: council.accepted.draftVersion,
    acceptedAt: council.accepted.acceptedAt,
    scope: 'text_only_no_external_action',
  };
}

export function buildCouncilCompletionContract(params: {
  council: Council;
  warRoomBaseUrl: string;
  capabilities: WorkspaceRuntimeCapabilities;
  chairTokenStatus?: ChairTokenReadiness;
  includeChairDiagnostics: boolean;
}): CouncilCompletionContract {
  const { council, warRoomBaseUrl, capabilities, chairTokenStatus, includeChairDiagnostics } = params;
  const assurance = getAssuranceSummary(council);
  const latestDraft = council.drafts[council.drafts.length - 1] ?? null;
  const diag: CouncilBlockerDiagnosis = includeChairDiagnostics
    ? diagnoseCouncilBlocker({ council, capabilities, chairTokenStatus })
    : { blockerCode: 'NONE', detail: `Council is ${council.status}.` };
  const hasSealedRound = council.status === 'round1_blind' || council.contributions.some((c) => c.sealed && !c.stale);
  const blockingFindings = hasSealedRound
    ? []
    : council.findings.filter((f) => f.severity === 'P0' || f.severity === 'P1');
  const openBlockingFindingsCount = blockingFindings.filter((f) => f.status === 'open').length;
  const resolvedBlockingFindings = blockingFindings.filter((f) => f.status === 'accepted' || f.status === 'rejected').length;
  const critiqueRequired = council.deliberationDepth === 'thorough';
  const revCritiques = hasSealedRound
    ? []
    : council.assignments.filter((a) => a.phase === 'critiquing' && a.briefRevision === council.briefRevision);
  const latestCritiqueDraftHash = revCritiques.at(-1)?.draftHash ?? null;
  const targetCritiques = latestCritiqueDraftHash
    ? revCritiques.filter((a) => a.draftHash === latestCritiqueDraftHash)
    : [];
  const nonChairSeats = council.seats.filter((s) => s.seatId !== council.chairSeatId);
  const requiredCriticSeats = critiqueRequired
    ? nonChairSeats
    : nonChairSeats.filter((s) => targetCritiques.some((a) => a.seatId === s.seatId));
  const requiredCritics = requiredCriticSeats.map((s) => s.seatId);
  const directCritiques =
    hasSealedRound || !latestCritiqueDraftHash
      ? []
      : council.contributions.filter(
          (c) =>
            (c.kind === 'critique' || c.kind === 'sign_off') &&
            !c.stale &&
            !c.sealed &&
            c.provenance !== 'relayed_by_orchestrator' &&
            c.briefRevision === council.briefRevision &&
            c.draftHash === latestCritiqueDraftHash,
        );
  const completedCritics = requiredCritics.filter((seatId) => {
    const seatAsgns = targetCritiques.filter((a) => a.seatId === seatId);
    const lastCompletedIdx = seatAsgns.map((a) => a.status).lastIndexOf('completed');
    if (lastCompletedIdx < 0) return false;
    if (seatAsgns.slice(lastCompletedIdx + 1).some((a) => a.status !== 'completed')) return false;
    return directCritiques.some((c) => c.seatId === seatId);
  });
  const completedSet = new Set(completedCritics);
  const missingCritics = requiredCritics.filter((seatId) => !completedSet.has(seatId));
  const verifiedCompletedCritics = completedCritics.filter((seatId) =>
    directCritiques.some(
      (c) =>
        c.seatId === seatId &&
        isContributionVendorVerified(council, c) &&
        normalizeVendor(c.vendor) !== 'custom',
    ),
  );
  const verifiedCriticVendors = Array.from(
    new Set(
      directCritiques
        .filter((c) => completedSet.has(c.seatId) && isContributionVendorVerified(council, c) && normalizeVendor(c.vendor) !== 'custom')
        .map((c) => normalizeVendor(c.vendor)),
    ),
  );
  const exposeCriticIdentities = includeChairDiagnostics && !hasSealedRound;
  const critiqueVerification: CritiqueVerificationSummary = {
    required: critiqueRequired,
    requiredCount: requiredCritics.length,
    completedCount: completedCritics.length,
    requiredCritics: exposeCriticIdentities ? requiredCritics : [],
    completedCritics: exposeCriticIdentities ? completedCritics : [],
    missingCritics: exposeCriticIdentities ? missingCritics : [],
    verifiedCriticVendors: exposeCriticIdentities ? verifiedCriticVendors : [],
    allParticipatingVendorsCritiqued:
      requiredCritics.length > 0 &&
      missingCritics.length === 0 &&
      verifiedCompletedCritics.length === requiredCritics.length,
    resolvedBlockingFindings,
    openBlockingFindings: openBlockingFindingsCount,
  };
  const fullManifest = buildEvidenceManifest(council);
  const unrestrictedIds = new Set((council.attachments ?? []).filter((a) => !a.restrictedSeats).map((a) => a.id));
  const visibleItems = includeChairDiagnostics
    ? fullManifest.items
    : fullManifest.items.filter((i) => unrestrictedIds.has(i.id));
  const requiredItems = visibleItems.filter((i) => i.tier === 'required');
  const deliveryMap = council.seatEvidenceDelivery ?? {};
  const coverageBySeat: Record<string, SeatEvidenceCoverage> = {};
  const missingRequiredSet = new Set<string>();
  let hasAnyMissingRequired = false;
  const allSeats = council.seats;
  for (const seat of allSeats) {
    const visibleRequired = (council.attachments ?? [])
      .filter((a) => resolveAttachmentTier(a) === 'required' && (!a.restrictedSeats || a.restrictedSeats.includes(seat.seatId)))
      .map((a) => a.id);
    const rec = deliveryMap[seat.seatId];
    const deliveredSet = new Set<string>([
      ...(rec?.deliveredDirectly ?? []),
      ...(rec?.deliveredViaContactSheet ?? []),
      ...(rec?.deliveredAsExtractedText ?? []),
    ]);
    const missingRequired = visibleRequired.filter((id) => !rec || rec.manifestRevision !== fullManifest.evidenceRevision || !deliveredSet.has(id));
    if (missingRequired.length > 0) hasAnyMissingRequired = true;
    for (const id of missingRequired) {
      if (includeChairDiagnostics || unrestrictedIds.has(id)) missingRequiredSet.add(id);
    }

    const seatText = hasSealedRound
      ? ''
      : [
          ...council.contributions
            .filter((c) => c.seatId === seat.seatId && !c.stale && !c.sealed && c.briefRevision === council.briefRevision)
            .map((c) => `${c.summary}\n${c.body}\n${c.artifactHtml ?? ''}`),
          ...(seat.seatId === council.chairSeatId && latestDraft && latestDraft.briefRevision === council.briefRevision
            ? [`${latestDraft.markdown}\n${latestDraft.artifactHtml ?? ''}`]
            : []),
        ].join('\n');
    const seatVisibleIds = new Set(
      (council.attachments ?? [])
        .filter((a) => !a.restrictedSeats || a.restrictedSeats.includes(seat.seatId))
        .map((a) => a.id),
    );
    const citedIds = seatText
      ? fullManifest.items
          .filter((i) => seatVisibleIds.has(i.id) && (seatText.includes(i.id) || seatText.includes(i.filename) || seatText.includes(i.placeholder)))
          .map((i) => i.id)
      : [];
    const visibleId = (id: string) => includeChairDiagnostics || unrestrictedIds.has(id);
    coverageBySeat[seat.seatId] = {
      manifestRevision: rec?.manifestRevision ?? null,
      deliveredDirectly: (rec?.deliveredDirectly ?? []).filter(visibleId),
      deliveredViaContactSheet: (rec?.deliveredViaContactSheet ?? []).filter(visibleId),
      deliveredAsExtractedText: (rec?.deliveredAsExtractedText ?? []).filter(visibleId),
      omitted: (rec?.omitted ?? []).filter(visibleId),
      citedIds: citedIds.filter(visibleId),
      missingRequired: missingRequired.filter(visibleId),
    };
  }
  const visibleTruncated = includeChairDiagnostics
    ? fullManifest.truncatedFiles
    : fullManifest.truncatedFiles.filter((id) => unrestrictedIds.has(id));
  const visibleFailed = includeChairDiagnostics
    ? fullManifest.failedFiles
    : fullManifest.failedFiles.filter((id) => unrestrictedIds.has(id));
  const visibleSeatLimitations: Record<string, SeatLimitation[]> = {};
  if (includeChairDiagnostics && council.seatLimitations) {
    for (const [sid, list] of Object.entries(council.seatLimitations)) {
      if (!Array.isArray(list) || list.length === 0) continue;
      const current = list.filter(
        (lim) =>
          (lim.briefRevision === undefined || lim.briefRevision === council.briefRevision) &&
          (lim.manifestRevision === undefined || lim.manifestRevision === fullManifest.evidenceRevision),
      );
      if (current.length === 0) continue;
      visibleSeatLimitations[sid] = current.map((lim) => ({
        ...lim,
        attachmentIds: lim.attachmentIds.filter((id) => includeChairDiagnostics || unrestrictedIds.has(id)),
      }));
    }
  }
  // Expose delivery coverage (never sealed citations) and limitations to authenticated owners even while Round 1 is sealed.
  const evidenceVerification: EvidenceVerificationSummary = {
    manifestRevision: fullManifest.evidenceRevision,
    totalFiles: visibleItems.length,
    requiredFiles: requiredItems.length,
    truncatedFiles: visibleTruncated,
    failedFiles: visibleFailed,
    requiredEvidenceDeliveredToAll: fullManifest.requiredFiles === 0 || (allSeats.length > 0 && !hasAnyMissingRequired),
    missingRequiredEvidence: Array.from(missingRequiredSet),
    coverageBySeat: includeChairDiagnostics ? coverageBySeat : {},
    seatLimitations: visibleSeatLimitations,
  };
  let spend: CouncilSpendDiagnostics | undefined;
  let proposerProgress: ProposerProgressSummary | undefined;
  if (includeChairDiagnostics) {
    const spentUsd = Math.round(getCouncilSpentUsd(council) * 1_000_000) / 1_000_000;
    const budgetCapUsd = council.budgetCapUsd ?? 0;
    const outstandingReservedUsd = computeOutstandingReservedUsd(council);
    const remainingHeadroomUsd = Math.max(0, Math.round((budgetCapUsd - spentUsd - outstandingReservedUsd) * 1_000_000) / 1_000_000);
    spend = { spentUsd, budgetCapUsd, outstandingReservedUsd, remainingHeadroomUsd };

    const r1AssignedSet = new Set(
      council.assignments
        .filter((a) => a.phase === 'round1_blind' && a.briefRevision === council.briefRevision)
        .map((a) => a.seatId),
    );
    const proposerSeats = council.seats.filter((s) => s.seatId !== council.chairSeatId && (r1AssignedSet.size === 0 || r1AssignedSet.has(s.seatId)));
    const seatsStatus: ProposerSeatStatus[] = proposerSeats.map((seat) => {
      const proposal = council.contributions.find(
        (c) => c.seatId === seat.seatId && c.kind === 'proposal' && !c.stale && c.provenance !== 'relayed_by_orchestrator' && c.briefRevision === council.briefRevision,
      );
      const latestAsgn = council.assignments
        .filter((a) => a.seatId === seat.seatId && a.phase === 'round1_blind' && a.briefRevision === council.briefRevision)
        .at(-1);
      const lastErrTrace = council.handoffTrace
        .filter(
          (t) =>
            t.seatId === seat.seatId &&
            (t.stage === 'skipped' || t.stage === 'timed_out') &&
            (!latestAsgn || t.createdAt >= latestAsgn.createdAt),
        )
        .at(-1);
      let status: ProposerSeatStatus['status'] = 'pending';
      if (proposal) status = proposal.sealed ? 'sealed' : 'submitted';
      else if (latestAsgn?.status === 'active') status = 'active';
      else if (lastErrTrace?.stage === 'skipped') status = 'failed';
      else if (latestAsgn?.status === 'timed_out' || latestAsgn?.status === 'revoked') status = 'timed_out';
      return {
        seatId: seat.seatId,
        vendor: seat.vendor,
        modelId: seat.modelId,
        status,
        costUsd: Math.round((council.seatMetrics[seat.seatId]?.costUsd ?? 0) * 1_000_000) / 1_000_000,
        ...(!proposal && lastErrTrace ? { lastError: lastErrTrace.detail } : {}),
      };
    });
    proposerProgress = {
      totalProposers: proposerSeats.length,
      quorumRequired: council.quorumCount,
      sealedCount: seatsStatus.filter((s) => s.status === 'sealed' || s.status === 'submitted').length,
      activeCount: seatsStatus.filter((s) => s.status === 'active').length,
      failedOrTimedOutCount: seatsStatus.filter((s) => s.status === 'failed' || s.status === 'timed_out').length,
      seats: seatsStatus,
    };
  }
  const openOwnerQuestionsCount = council.ownerQueue.filter((q) => q.status === 'open').length;
  const terminal = council.status === 'accepted' || council.status === 'killed';
  const recommendedNextAction =
    council.status === 'accepted'
      ? 'Decision accepted; retrieve canonical artifact or hand off decisionRef.'
      : council.status === 'killed'
        ? 'Council is closed.'
        : council.paused
          ? 'Council is paused; resume in War Room to continue.'
          : diag.blockerCode !== 'NONE'
            ? diag.remediation ?? 'Inspect diagnostics and recover via council_recover.'
            : council.status === 'degraded'
              ? diag.remediation ?? 'Council is degraded; inspect diagnostics and recover via council_recover or accept as degraded.'
              : council.status === 'ready_to_accept' && latestDraft
                ? `Review Draft v${latestDraft.version} and accept via council_accept(draft_hash="${latestDraft.draftHash}").`
                : openOwnerQuestionsCount > 0
                  ? `Review ${openOwnerQuestionsCount} open owner question(s) in War Room or steer via council_steer.`
                  : council.status === 'round1_blind'
                    ? 'Wait for Blind Round 1 proposals or force-unseal via council_unseal.'
                    : `Wait for active '${council.status}' phase to complete.`;
  const origin = warRoomBaseUrl.replace(/\/+$/, '');
  const minRound1Rev = council.assignments
    .filter((a) => a.phase === 'round1_blind')
    .reduce((maxRev, a) => Math.max(maxRev, a.briefRevision), 1);
  const verifiedRound1ProposerSeats = new Set(
    council.contributions
      .filter(
        (c) =>
          c.kind === 'proposal' &&
          c.seatId !== council.chairSeatId &&
          !c.stale &&
          !c.sealed &&
          c.provenance !== 'relayed_by_orchestrator' &&
          c.briefRevision >= minRound1Rev &&
          isContributionVendorVerified(council, c),
      )
      .map((c) => c.seatId),
  );
  const quorumMet =
    assurance.verifiedVendorCount >= Math.max(2, council.quorumCount) &&
    verifiedRound1ProposerSeats.size >= council.quorumCount;
  const acceptedCleanly =
    council.status === 'ready_to_accept' ||
    (council.status === 'accepted' &&
      council.accepted?.draftHash === latestDraft?.draftHash &&
      (council.accepted?.acceptedFromStatus === undefined || council.accepted.acceptedFromStatus === 'ready_to_accept'));
  const hasPendingCurrentAssignments = council.assignments.some(
    (a) => a.briefRevision === council.briefRevision && a.status === 'active',
  );
  const gateBlockedByHint =
    latestDraft?.gateOutcomeHint === 'needs_evidence' || latestDraft?.gateOutcomeHint === 'needs_preference';
  const protocolComplete =
    !hasSealedRound &&
    assurance.draftReady &&
    quorumMet &&
    acceptedCleanly &&
    !hasPendingCurrentAssignments &&
    !gateBlockedByHint &&
    openOwnerQuestionsCount === 0 &&
    assurance.assuranceLevel !== 'advisory_insufficient_quorum' &&
    openBlockingFindingsCount === 0 &&
    (critiqueVerification.requiredCount === 0 || missingCritics.length === 0) &&
    (!critiqueRequired || critiqueVerification.allParticipatingVendorsCritiqued);
  return {
    councilId: council.id,
    briefRevision: council.briefRevision,
    phase: council.status,
    chairSeatId: council.chairSeatId,
    blockerCode: diag.blockerCode,
    blockerDetail: diag.detail,
    ...(diag.remediation ? { blockerRemediation: diag.remediation } : {}),
    ...(includeChairDiagnostics && diag.budgetShortfall ? { budgetShortfall: diag.budgetShortfall } : {}),
    assuranceLevel: assurance.assuranceLevel,
    draftReady: assurance.draftReady,
    protocolComplete,
    verifiedVendorCount: assurance.verifiedVendorCount,
    unverifiedContributionCount: assurance.unverifiedContributionCount,
    relayedContributionCount: assurance.relayedContributionCount,
    quorumMet,
    latestDraftHash: latestDraft?.draftHash ?? null,
    openBlockingFindingsCount,
    openOwnerQuestionsCount,
    handoffCount: council.handoffs?.length ?? 0,
    ...(spend ? { spend } : {}),
    ...(proposerProgress ? { proposerProgress } : {}),
    critiqueVerification,
    evidenceVerification,
    terminal,
    recommendedNextAction,
    warRoomUrl: `${origin}/?council=${encodeURIComponent(council.id)}`,
    decisionRef: buildDecisionRef(council),
  };
}
