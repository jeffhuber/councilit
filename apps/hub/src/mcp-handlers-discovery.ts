import {
  DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD,
  getOllamaModelFamily,
  isAssignmentCurrentlyActive,
  isConcreteOllamaFamily,
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
  normalizeVendor,
  ProtocolError,
  WorkspaceIdSchema,
  type Council,
  type WorkspaceId,
} from '@councilit/shared';
import type { AuthContext } from './auth.js';
import { buildCouncilCompletionContract } from './byoo.js';
import type { WorkspaceCapabilitiesSnapshot } from './mcp-handlers-read.js';
import { checkRoomScope, requiresVendorAttestation, resolveReadSeat } from './mcp-scope.js';
import type { ChairTokenReadiness, CouncilStore } from './store.js';
import type { WakeDispatcher } from './wakes.js';

export interface McpDiscoveryHandlerContext {
  store: CouncilStore;
  wakes: WakeDispatcher;
  publicBaseUrl: string;
  warRoomBaseUrl?: string;
  getWorkspaceCapabilities?: (workspaceId: WorkspaceId) => WorkspaceCapabilitiesSnapshot;
}

export type McpDiscoveryHandlerResult =
  | { handled: true; payload: unknown }
  | { handled: false };

function getWorkspaceCapabilitiesSnapshot(
  ctx: McpDiscoveryHandlerContext,
  workspaceId: WorkspaceId,
): WorkspaceCapabilitiesSnapshot {
  return (
    ctx.getWorkspaceCapabilities?.(workspaceId) ?? {
      runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
      hostedProviders: { anthropic: false, openai: false, google: false },
      hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
    }
  );
}

export async function handleDiscoveryMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  authCtx: AuthContext,
  ctx: McpDiscoveryHandlerContext,
): Promise<McpDiscoveryHandlerResult> {
  if (toolName === 'council_capabilities') {
    if (authCtx.councilId !== null) {
      throw new ProtocolError('FORBIDDEN_ROOM', 'Room-scoped token cannot inspect workspace capabilities.');
    }
    let requestedWs: WorkspaceId | undefined;
    if (args.workspaceId !== undefined) {
      if (typeof args.workspaceId !== 'string' || !args.workspaceId.trim()) {
        throw new ProtocolError('INVALID_WORKSPACE', 'workspaceId must be a valid workspace slug.');
      }
      const parsedWs = WorkspaceIdSchema.safeParse(args.workspaceId.trim());
      if (!parsedWs.success) {
        throw new ProtocolError('INVALID_WORKSPACE', 'workspaceId must be a valid workspace slug.');
      }
      requestedWs = parsedWs.data;
    }
    if (!authCtx.isGlobalAdmin && requestedWs && requestedWs !== authCtx.workspaceId) {
      throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Token cannot inspect capabilities of another workspace.');
    }
    const targetWorkspace = (authCtx.isGlobalAdmin ? (requestedWs ?? authCtx.workspaceId) : authCtx.workspaceId) as WorkspaceId;
    const cap = getWorkspaceCapabilitiesSnapshot(ctx, targetWorkspace);
    const clis = cap.runner.capabilities
      ? {
          claude: Boolean(cap.runner.capabilities.claude),
          agy: Boolean(cap.runner.capabilities.agy),
          codex: Boolean(cap.runner.capabilities.codex),
          ollama: Boolean(cap.runner.capabilities.ollama),
        }
      : { claude: false, agy: false, codex: false, ollama: false };
    const ollamaModels = cap.runner.online && cap.runner.capabilities ? [...cap.runner.capabilities.ollamaModels] : [];
    const distinctOllamaFamilies = [
      ...new Set(ollamaModels.map((m) => getOllamaModelFamily(m)).filter(isConcreteOllamaFamily)),
    ];
    const runnerCliCount = [clis.claude, clis.agy, clis.codex].filter(Boolean).length;
    const hostedCount = Object.values(cap.hostedProviders).filter(Boolean).length + (cap.xaiAutoEnabled ? 1 : 0);
    const runnerCliReady = cap.runner.online && runnerCliCount >= 2;
    const offlineOllamaReady = cap.runner.online && clis.ollama && distinctOllamaFamilies.length >= 2;
    const hostedCloudReady = hostedCount >= 2;
    const availablePanels: Array<'runner_cli' | 'offline_ollama' | 'hosted_cloud' | 'manual'> = [
      ...(runnerCliReady ? (['runner_cli'] as const) : []),
      ...(offlineOllamaReady ? (['offline_ollama'] as const) : []),
      ...(hostedCloudReady ? (['hosted_cloud'] as const) : []),
      'manual',
    ];
    const recommendedPanel = runnerCliReady ? 'runner_cli' : offlineOllamaReady ? 'offline_ollama' : 'manual';
    const hasDevinWebhook = Boolean(ctx.wakes.resolveDevinWebhook(targetWorkspace));
    const hasGrokWebhook = ctx.wakes.hasGrokWebhook(targetWorkspace);
    const chairOptions: string[] = [
      ...(cap.runner.online && runnerCliCount >= 1 ? ['runner_cli'] : []),
      ...(cap.runner.online && clis.ollama && ollamaModels.length >= 1 ? ['ollama'] : []),
      ...(hostedCount >= 1 ? ['hub-chair'] : []),
      ...(hasDevinWebhook ? ['devin-council-bot'] : []),
      'manual',
    ];
    const authVendor = normalizeVendor(authCtx.vendor);
    const vendorVerified =
      !authCtx.isGlobalAdmin &&
      authVendor !== 'custom' &&
      (!requiresVendorAttestation(authCtx) || authCtx.scopes.includes('council:vendor_verified'));
    const chairTokenHealth: Record<string, ChairTokenReadiness> = {};
    const seatsToProbe = new Set<string>();
    if (hasDevinWebhook) seatsToProbe.add('devin-council-bot');
    if (typeof args.chairSeatId === 'string' && args.chairSeatId.trim() && !args.chairSeatId.includes(':')) {
      seatsToProbe.add(args.chairSeatId.trim());
    }
    for (const sId of seatsToProbe) {
      chairTokenHealth[sId] = await ctx.store.getChairTokenReadiness(targetWorkspace, sId);
    }
    return {
      handled: true,
      payload: {
        workspaceId: targetWorkspace,
        warRoomBaseUrl: (ctx.warRoomBaseUrl ?? ctx.publicBaseUrl).replace(/\/+$/, ''),
        authenticatedAs: {
          seatId: authCtx.seatId,
          vendor: authVendor,
          isOwner: authCtx.isOwner,
          vendorVerified,
        },
        runner: {
          online: cap.runner.online,
          clis,
          ollamaModels,
          distinctOllamaFamilies,
        },
        hostedCloud: {
          providers: cap.hostedProviders,
          sources: cap.hostedProviderSources,
          ...(cap.xaiConfigured ? { xaiConfigured: true, xaiAutoEnabled: Boolean(cap.xaiAutoEnabled), xaiModel: cap.xaiModel ?? 'grok-4' } : {}),
          availableCount: hostedCount,
          requiresOptIn: true,
          defaultBudgetCapUsd: DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD,
          maxBudgetCapUsd: MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
        },
        webhooks: { devin: hasDevinWebhook, grok: hasGrokWebhook },
        chairTokenHealth,
        availablePanels,
        recommendedPanel,
        chairOptions,
      },
    };
  }

  if (toolName === 'council_inbox') {
    const includeArchived = args.include_archived === true;
    const needsAttentionOnly = args.needs_attention_only === true;
    const warRoomOrigin = (ctx.warRoomBaseUrl ?? ctx.publicBaseUrl).replace(/\/+$/, '');
    const all = await ctx.store.listCouncils(authCtx.workspaceId);
    const capCache = new Map<string, WorkspaceCapabilitiesSnapshot>();
    const getRuntimeCaps = (wsId: Council['workspaceId']) => {
      let cap = capCache.get(wsId);
      if (!cap) {
        cap = getWorkspaceCapabilitiesSnapshot(ctx, wsId);
        capCache.set(wsId, cap);
      }
      return {
        runner: cap.runner,
        hostedProviders: cap.hostedProviders,
        xaiConfigured: cap.xaiConfigured,
        hasDevinWebhook: Boolean(ctx.wakes.resolveDevinWebhook(wsId)),
      };
    };
    const accessible = all.filter((c) => {
      if (!includeArchived && c.archived) return false;
      try {
        checkRoomScope(authCtx, c, 'read');
        return true;
      } catch {
        return false;
      }
    });
    const visible = [];
    for (const c of accessible) {
      const readSeat = resolveReadSeat(c, authCtx);
      const chairSeat = c.seats.find((s) => s.seatId === c.chairSeatId);
      const chairTokenStatus =
        authCtx.isOwner && chairSeat && chairSeat.wakeMode !== 'byok_api' && chairSeat.wakeMode !== 'push_runner'
          ? await ctx.store.getChairTokenReadiness(c.workspaceId, c.chairSeatId, {
              councilId: c.id,
              requiredVendor: chairSeat.vendorVerified && chairSeat.vendor !== 'custom' ? chairSeat.vendor : null,
            })
          : undefined;
      const completion = buildCouncilCompletionContract({
        council: c,
        warRoomBaseUrl: warRoomOrigin,
        capabilities: getRuntimeCaps(c.workspaceId),
        chairTokenStatus,
        includeChairDiagnostics: authCtx.isOwner,
      });
      const openOwnerQuestions = authCtx.isOwner
        ? c.ownerQueue
            .filter((q) => q.status === 'open')
            .map((q) => ({
              id: q.id,
              seatId: q.seatId,
              question: q.question,
              actionType: q.actionType,
              trustLevel: 'untrusted_peer_data' as const,
              createdAt: q.createdAt,
            }))
        : [];
      const needsOwnerAction =
        openOwnerQuestions.length > 0 ||
        c.status === 'ready_to_accept' ||
        c.status === 'needs_evidence' ||
        c.status === 'needs_preference' ||
        c.status === 'degraded' ||
        completion.blockerCode !== 'NONE';
      if (needsAttentionOnly && !needsOwnerAction) continue;
      visible.push({
        councilId: c.id,
        title: c.title,
        status: c.status,
        archived: Boolean(c.archived),
        round: c.round,
        briefRevision: c.briefRevision,
        warRoomUrl: completion.warRoomUrl,
        needsOwnerAction,
        ...(authCtx.isOwner ? { openOwnerQuestions } : {}),
        latestDraftHash: completion.latestDraftHash,
        assuranceLevel: completion.assuranceLevel,
        blockerCode: completion.blockerCode,
        blockerDetail: completion.blockerDetail,
        recommendedNextAction: completion.recommendedNextAction,
        decisionRef: completion.decisionRef,
        yourActiveAssignment: readSeat.allowUnseatedObserver
          ? null
          : c.assignments.find((a) => a.seatId === readSeat.seatId && isAssignmentCurrentlyActive(c, a)) ?? null,
      });
    }
    return { handled: true, payload: { authenticatedAs: authCtx.seatId, councils: visible } };
  }

  return { handled: false };
}
