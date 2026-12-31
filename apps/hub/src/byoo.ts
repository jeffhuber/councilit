import {
  getOllamaModelFamily,
  HOSTED_DEFAULT_MODELS,
  isConcreteOllamaFamily,
  normalizeVendor,
  ProtocolError,
  type CreateCouncilInput,
  type ModelVendor,
  type SeatConfig,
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
  | 'PROVIDER_UNAVAILABLE';

export interface WorkspaceRuntimeCapabilities {
  runner: RunnerStatus;
  hostedProviders: Record<ModelVendor, boolean>;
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
  const configuredHosted = (['anthropic', 'openai', 'google'] as const).filter((v) => hostedProviders[v]);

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
    const chairVendor = firstHostedVendor(hostedProviders)!;
    const meta: Record<ModelVendor, { seatId: string; name: string }> = {
      anthropic: { seatId: 'claude-cloud', name: 'Claude (Cloud)' },
      openai: { seatId: 'openai-cloud', name: 'OpenAI (Cloud)' },
      google: { seatId: 'gemini-cloud', name: 'Gemini (Cloud)' },
    };
    seats = [
      { seatId: 'hub-chair', displayName: 'Built-in Hub Chair', vendor: chairVendor, vendorVerified: true, modelId: HOSTED_DEFAULT_MODELS[chairVendor], wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
      ...configuredHosted.map((v) => ({ seatId: meta[v].seatId, displayName: meta[v].name, vendor: v, vendorVerified: true, modelId: HOSTED_DEFAULT_MODELS[v], wakeMode: 'byok_api' as const, role: 'proposer' as const, leaseSeconds: 300 })),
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
    const chairVendor = firstHostedVendor(hostedProviders);
    if (!chairVendor) throw new ProtocolError('PROVIDER_UNAVAILABLE', 'No hosted cloud provider configured for hub-chair.');
    return { seatId: 'hub-chair', displayName: 'Built-in Hub Chair', vendor: chairVendor, vendorVerified: true, modelId: HOSTED_DEFAULT_MODELS[chairVendor], wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 };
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
    if (!capabilities.hostedProviders[chairSeat.vendor as ModelVendor]) {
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
