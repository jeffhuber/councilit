import {
  computeCouncilDelta,
  getVisibleViewForSeat,
  isAssignmentCurrentlyActive,
  ProtocolError,
  type Council,
  type HostedProviderSource,
  type ModelVendor,
  type WorkspaceId,
} from '@councilit/shared';
import type { AuthContext } from './auth.js';
import { buildCouncilCompletionContract } from './byoo.js';
import { checkRoomScope, resolveReadSeat } from './mcp-scope.js';
import type { CouncilStore } from './store.js';
import type { RunnerStatus, WakeDispatcher } from './wakes.js';

export interface WorkspaceCapabilitiesSnapshot {
  runner: RunnerStatus;
  hostedProviders: Record<ModelVendor, boolean>;
  hostedProviderSources: Record<ModelVendor, HostedProviderSource>;
  xaiConfigured?: boolean;
  xaiAutoEnabled?: boolean;
  xaiModel?: string;
}

export interface McpReadHandlerContext {
  store: CouncilStore;
  wakes: WakeDispatcher;
  publicBaseUrl: string;
  warRoomBaseUrl?: string;
  getWorkspaceCapabilities?: (workspaceId: WorkspaceId) => WorkspaceCapabilitiesSnapshot;
  waitForUpdate: (councilId: string, timeoutMs: number) => Promise<void>;
  runLocked: <T>(councilId: string, fn: () => Promise<T>) => Promise<T>;
  getObserverCursor: (councilId: string, auth: AuthContext) => number;
  setObserverCursor: (councilId: string, auth: AuthContext, cursor: number) => void;
}

export type McpReadHandlerResult =
  | { handled: true; payload: unknown }
  | { handled: false };

function markChairHandoffsRead(
  council: Council,
  effectiveSeat: string,
  readTs: string,
  view: ReturnType<typeof getVisibleViewForSeat>,
): boolean {
  let markedHandoffRead = false;
  if (effectiveSeat === council.chairSeatId && council.handoffs?.length) {
    for (const h of council.handoffs) {
      if (
        h.briefRevision === council.briefRevision &&
        h.targetChairSeatId === effectiveSeat &&
        (h.status === 'received' || h.status === 'assigned')
      ) {
        h.status = 'read';
        h.readAt = readTs;
        markedHandoffRead = true;
      }
    }
    if (markedHandoffRead && view.pendingHandoffs) {
      view.pendingHandoffs = view.pendingHandoffs.map((h) =>
        h.status === 'received' || h.status === 'assigned' ? { ...h, status: 'read', readAt: readTs } : h,
      );
    }
  }
  return markedHandoffRead;
}

export async function handleReadMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  authCtx: AuthContext,
  ctx: McpReadHandlerContext,
): Promise<McpReadHandlerResult> {
  if (toolName === 'council_read') {
    const councilId = String(args.council_id ?? '');
    const warRoomOrigin = (ctx.warRoomBaseUrl ?? ctx.publicBaseUrl).replace(/\/+$/, '');
    const { view, councilSnap } = await ctx.runLocked(councilId, async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const council = await ctx.store.getCouncil(councilId);
        if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
        checkRoomScope(authCtx, council, 'read');
        const { seatId: effectiveSeat, allowUnseatedObserver } = resolveReadSeat(council, authCtx);
        const prevCursor = allowUnseatedObserver
          ? ctx.getObserverCursor(councilId, authCtx)
          : (council.seatCursors[effectiveSeat] ?? 0);
        const prevUpdatedAt = council.updatedAt;
        const prevNextCursor = council.nextCursor;
        const explicitSince = typeof args.since_cursor === 'number' ? args.since_cursor : undefined;
        const v = getVisibleViewForSeat(
          council,
          effectiveSeat,
          explicitSince ?? (allowUnseatedObserver ? prevCursor : undefined),
          { allowUnseatedObserver },
        );
        if (allowUnseatedObserver) {
          if (v.newCursor > prevCursor) ctx.setObserverCursor(councilId, authCtx, v.newCursor);
          return { view: v, councilSnap: council };
        }
        const prevMs = Date.parse(council.updatedAt);
        const readTs = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
        const markedHandoffRead = markChairHandoffsRead(council, effectiveSeat, readTs, v);
        if (v.newCursor === prevCursor && !markedHandoffRead) return { view: v, councilSnap: council };
        if (council.paused && !council.pausedAt) council.pausedAt = prevUpdatedAt;
        council.updatedAt = readTs;
        const saved = await ctx.store.saveCouncilIfUnchanged(council, prevUpdatedAt, prevNextCursor, 'council.read', effectiveSeat);
        if (saved) return { view: v, councilSnap: council };
      }
      throw new ProtocolError('CONCURRENT_MODIFICATION', 'Council was modified concurrently; please retry.');
    });
    const cap = ctx.getWorkspaceCapabilities?.(councilSnap.workspaceId) ?? {
      runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
      hostedProviders: { anthropic: false, openai: false, google: false },
      hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
    };
    const chairSeat = councilSnap.seats.find((s) => s.seatId === councilSnap.chairSeatId);
    const chairTokenStatus =
      authCtx.isOwner && chairSeat && chairSeat.wakeMode !== 'byok_api' && chairSeat.wakeMode !== 'push_runner'
        ? await ctx.store.getChairTokenReadiness(councilSnap.workspaceId, councilSnap.chairSeatId, {
            councilId: councilSnap.id,
            requiredVendor: chairSeat.vendorVerified && chairSeat.vendor !== 'custom' ? chairSeat.vendor : null,
          })
        : undefined;
    const completion = buildCouncilCompletionContract({
      council: councilSnap,
      warRoomBaseUrl: warRoomOrigin,
      capabilities: {
        runner: cap.runner,
        hostedProviders: cap.hostedProviders,
        xaiConfigured: cap.xaiConfigured,
        hasDevinWebhook: Boolean(ctx.wakes.resolveDevinWebhook(councilSnap.workspaceId)),
      },
      chairTokenStatus,
      includeChairDiagnostics: authCtx.isOwner,
    });
    const continuitySummary = `${councilSnap.id} (${councilSnap.status}, rev ${councilSnap.briefRevision}, chair=${councilSnap.chairSeatId}, assurance=${completion.assuranceLevel}, blocker=${completion.blockerCode}): ${completion.recommendedNextAction}`;
    const readSeat = resolveReadSeat(councilSnap, authCtx).seatId;
    const exposeDelta =
      councilSnap.status !== 'briefed' &&
      councilSnap.status !== 'round1_blind' &&
      !(councilSnap.status === 'critiquing' && !authCtx.isGlobalAdmin && readSeat !== councilSnap.chairSeatId);
    return {
      handled: true,
      payload: {
        ...view,
        completion,
        continuitySummary,
        ...(exposeDelta ? { councilDelta: computeCouncilDelta(councilSnap, { includePeerSummaries: false }) } : {}),
      },
    };
  }

  if (toolName === 'council_open') {
    const council = await ctx.store.getCouncil(String(args.council_id ?? ''));
    if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
    checkRoomScope(authCtx, council, 'read');
    const { seatId: effectiveReadSeat, allowUnseatedObserver } = resolveReadSeat(council, authCtx);
    const anonymizePeers =
      council.status === 'critiquing' &&
      !authCtx.isGlobalAdmin &&
      (allowUnseatedObserver || effectiveReadSeat !== council.chairSeatId);
    const requested = new Set(Array.isArray(args.contribution_ids) ? args.contribution_ids.map(String) : []);
    const items = council.contributions
      .filter(
        (c) =>
          requested.has(c.id) &&
          (!c.stale || authCtx.isGlobalAdmin) &&
          (!c.sealed || (!allowUnseatedObserver && c.seatId === effectiveReadSeat) || authCtx.isGlobalAdmin),
      )
      .map((c) => {
        const redactAuthor = anonymizePeers && (allowUnseatedObserver || c.seatId !== effectiveReadSeat);
        const anonLabel = council.anonMap[c.seatId] ?? 'Peer Proposal';
        return {
          id: c.id,
          trustLevel: c.kind === 'owner_steer' ? 'authoritative_owner_steering' : 'untrusted_peer_data',
          kind: c.kind,
          briefRevision: c.briefRevision,
          body: c.body,
          ...(c.artifactHtml ? { artifactHtml: c.artifactHtml } : {}),
          findings: redactAuthor
            ? c.findings.map((f, idx) => ({
                ...f,
                id: `anon_finding_${idx + 1}`,
                seatId: anonLabel,
                vendor: 'anonymized',
                modelId: 'anonymized',
              }))
            : c.findings,
        };
      });
    return { handled: true, payload: { councilId: council.id, items } };
  }

  if (toolName === 'council_wait') {
    const councilId = String(args.council_id ?? '');
    const council = await ctx.store.getCouncil(councilId);
    if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
    checkRoomScope(authCtx, council, 'read');

    const timeoutSec = Math.min(50, Math.max(1, Number(args.timeout_seconds ?? 45)));
    const initialRead = resolveReadSeat(council, authCtx);
    const sinceCursor =
      typeof args.since_cursor === 'number'
        ? args.since_cursor
        : initialRead.allowUnseatedObserver
          ? ctx.getObserverCursor(councilId, authCtx)
          : (council.seatCursors[initialRead.seatId] ?? 0);

    const hasVisibleContribution = council.contributions.some(
      (c) =>
        !c.stale &&
        (!c.sealed || (!initialRead.allowUnseatedObserver && c.seatId === initialRead.seatId)) &&
        c.cursor > sinceCursor,
    );
    const latestDraft = council.drafts[council.drafts.length - 1] ?? null;
    const hasVisibleDraft = Boolean(
      latestDraft &&
        (latestDraft.cursor !== undefined
          ? latestDraft.cursor > sinceCursor
          : !initialRead.allowUnseatedObserver || sinceCursor === 0),
    );
    const hasVisibleAssignment =
      !initialRead.allowUnseatedObserver &&
      (council.assignments.some(
        (a) =>
          a.seatId === initialRead.seatId &&
          isAssignmentCurrentlyActive(council, a) &&
          (a.cursor === undefined || a.cursor > sinceCursor),
      ) ||
        (initialRead.seatId === council.chairSeatId &&
          Boolean(council.handoffs?.some((h) => h.targetChairSeatId === initialRead.seatId && (h.cursor ?? 0) > sinceCursor))));
    const hasStatusTransition = Boolean(
      council.statusCursor !== undefined && council.statusCursor > sinceCursor,
    );
    if (!hasVisibleContribution && !hasVisibleDraft && !hasVisibleAssignment && !hasStatusTransition) {
      await ctx.waitForUpdate(councilId, timeoutSec * 1000);
    }
    const view = await ctx.runLocked(councilId, async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const refreshed = await ctx.store.getCouncil(councilId);
        if (!refreshed) throw new ProtocolError('NOT_FOUND', 'Council not found.');
        checkRoomScope(authCtx, refreshed, 'read');
        const { seatId: effectiveSeat, allowUnseatedObserver } = resolveReadSeat(refreshed, authCtx);
        const prevCursor = allowUnseatedObserver
          ? ctx.getObserverCursor(councilId, authCtx)
          : (refreshed.seatCursors[effectiveSeat] ?? 0);
        const prevUpdatedAt = refreshed.updatedAt;
        const prevNextCursor = refreshed.nextCursor;
        const v = getVisibleViewForSeat(refreshed, effectiveSeat, sinceCursor, { allowUnseatedObserver });
        if (allowUnseatedObserver) {
          if (v.newCursor > prevCursor) ctx.setObserverCursor(councilId, authCtx, v.newCursor);
          return v;
        }
        const prevMs = Date.parse(refreshed.updatedAt);
        const readTs = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
        const markedHandoffRead = markChairHandoffsRead(refreshed, effectiveSeat, readTs, v);
        if (v.newCursor === prevCursor && !markedHandoffRead) return v;
        if (refreshed.paused && !refreshed.pausedAt) refreshed.pausedAt = prevUpdatedAt;
        refreshed.updatedAt = readTs;
        const saved = await ctx.store.saveCouncilIfUnchanged(
          refreshed,
          prevUpdatedAt,
          prevNextCursor,
          'council.wait_returned',
          effectiveSeat,
        );
        if (saved) return v;
      }
      throw new ProtocolError('CONCURRENT_MODIFICATION', 'Council was modified concurrently; please retry.');
    });
    return { handled: true, payload: view };
  }

  return { handled: false };
}
