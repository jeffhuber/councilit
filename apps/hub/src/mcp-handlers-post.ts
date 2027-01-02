import {
  ExternalContributionMetadataSchema, getAssuranceSummary, normalizeVendor, ProtocolError,
  retireExpiredAssignments, scanSensitiveData, sha256, submitContribution,
  type Council, type ExternalContributionMetadata, type FindingInput,
} from '@councilit/shared';
import type { AuthContext } from './auth.js';
import { checkRoomScope, ensureOwnerSeatIfNeeded, requiresVendorAttestation, resolvePostSeat } from './mcp-scope.js';
import type { WakeDispatcher } from './wakes.js';

export interface McpPostHandlerContext {
  mutateCouncilCas: <T>(
    councilId: string,
    eventType: string,
    actorSeatId: string | ((council: Council) => string),
    mutate: (council: Council) => T,
    resolveConsumeTokenId?: (value: T) => string | undefined,
  ) => Promise<{ council: Council; value: T }>;
  safeDispatchWake: (event: Parameters<WakeDispatcher['dispatch']>[0]) => ReturnType<WakeDispatcher['dispatch']>;
  onHostedCloudTrigger?: (council: Council) => void;
  getObserverCursor: (councilId: string, auth: AuthContext) => number;
}

export type McpPostHandlerResult = { handled: true; payload: unknown } | { handled: false };

function parseExtMeta(raw: unknown): ExternalContributionMetadata | undefined {
  if (raw === undefined) return undefined;
  const parsed = ExternalContributionMetadataSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError('INVALID_INPUT', `Invalid external_metadata: ${parsed.error.issues[0]?.message ?? 'malformed object'}.`);
  }
  return parsed.data;
}

function collectStrings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(collectStrings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(collectStrings);
  return [];
}

function assertRelaySafe(payload: unknown, rawAckHash: unknown): void {
  const strings = collectStrings(payload);
  const hits = strings.flatMap((t) => scanSensitiveData(t).map((m) => `${m.label} (${m.preview})`));
  if (hits.length === 0) return;
  const expectedHash = `sha256:${sha256(JSON.stringify(strings))}`;
  const providedHash = typeof rawAckHash === 'string' ? rawAckHash.trim() : '';
  if (providedHash !== expectedHash) {
    throw new ProtocolError(
      'SENSITIVE_DATA_DETECTED',
      `Sensitive credentials or PII detected in external import (${hits.join(', ')}). Redact or resend with acknowledgment_hash="${expectedHash}".`,
    );
  }
}

export async function handlePostMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  authCtx: AuthContext,
  ctx: McpPostHandlerContext,
): Promise<McpPostHandlerResult> {
  if (toolName !== 'council_post') return { handled: false };

  const councilId = String(args.council_id ?? '');
  const outcome = await ctx.mutateCouncilCas(
    councilId,
    'council.posted',
    (c) => resolvePostSeat(c, authCtx).seatId,
    (council) => {
      checkRoomScope(authCtx, council, 'post');
      if (authCtx.assignmentId) {
        if (authCtx.scopes.includes('council:chair')) {
          throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral Chair turn tokens are restricted to read and council_propose_draft.');
        }
        const providedAsgn = typeof args.assignment_id === 'string' ? args.assignment_id.trim() : '';
        if (!providedAsgn || providedAsgn !== authCtx.assignmentId) {
          throw new ProtocolError(
            'FORBIDDEN_ASSIGNMENT',
            `Ephemeral turn token is bound to assignment '${authCtx.assignmentId}'; matching assignment_id is required.`,
          );
        }
      }
      const rawProvenance = args.provenance;
      if (rawProvenance !== undefined && rawProvenance !== 'relayed_by_orchestrator' && rawProvenance !== 'unverified_direct') {
        throw new ProtocolError('INVALID_INPUT', 'provenance must be relayed_by_orchestrator or unverified_direct.');
      }
      const isBatchImport = args.external_entries !== undefined;
      if ((rawProvenance === 'relayed_by_orchestrator' || isBatchImport) && !authCtx.isOwner) {
        throw new ProtocolError('OWNER_ONLY', 'Only an authorized owner/orchestrator can relay external contributions.');
      }
      if ((rawProvenance === 'relayed_by_orchestrator' || isBatchImport) && authCtx.assignmentId) {
        throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens cannot relay external contributions.');
      }
      if (args.external_metadata !== undefined && rawProvenance !== 'relayed_by_orchestrator' && !isBatchImport) {
        throw new ProtocolError('INVALID_INPUT', 'external_metadata is only supported on relayed external contributions.');
      }
      const baseExtMeta = parseExtMeta(args.external_metadata);

      const expectedBriefRev = Number(args.expected_brief_revision);
      const prevStatus = council.status;
      const prevActiveChairIds = new Set(
        council.assignments.filter((a) => a.seatId === council.chairSeatId && a.status === 'active').map((a) => a.id),
      );
      const postNow = new Date();
      // Finalize any expired leases/blind round at postNow BEFORE applying provisional seat upgrades.
      retireExpiredAssignments(council, postNow);
      const { seatId: effectiveSeatId, isCollisionAlias } = resolvePostSeat(council, authCtx);
      const initialSeatCursor = ctx.getObserverCursor(councilId, authCtx);

      if (isBatchImport) {
        if (!Array.isArray(args.external_entries) || args.external_entries.length === 0 || args.external_entries.length > 12) {
          throw new ProtocolError('INVALID_INPUT', 'external_entries must be a non-empty array of 1 to 12 items.');
        }
        const validatedEntries = args.external_entries.map((item, idx) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new ProtocolError('INVALID_INPUT', `external_entries[${idx}] must be an object.`);
          }
          const e = item as Record<string, unknown>;
          const k = String(e.kind ?? '');
          if (!['proposal', 'critique', 'answer'].includes(k)) {
            throw new ProtocolError('INVALID_KIND', `external_entries[${idx}] unsupported kind '${k}'.`);
          }
          if (typeof e.summary !== 'string' || !e.summary.trim() || typeof e.body !== 'string' || !e.body.trim()) {
            throw new ProtocolError('EMPTY_CONTRIBUTION', `external_entries[${idx}] requires non-empty summary and body.`);
          }
          if (e.findings !== undefined && !Array.isArray(e.findings)) {
            throw new ProtocolError('INVALID_INPUT', `external_entries[${idx}].findings must be an array.`);
          }
          const entryMeta = parseExtMeta(e.external_metadata);
          const mergedMeta = baseExtMeta || entryMeta ? { ...baseExtMeta, ...entryMeta } : undefined;
          return {
            kind: k as 'proposal' | 'critique' | 'answer',
            summary: e.summary,
            body: e.body,
            findings: e.findings as FindingInput[] | undefined,
            externalMetadata: mergedMeta,
          };
        });
        assertRelaySafe(validatedEntries, args.acknowledgment_hash);
        const results = validatedEntries.map((entry) =>
          submitContribution(
            council,
            {
              seatId: effectiveSeatId,
              expectedBriefRevision: expectedBriefRev,
              expectedDraftHash: args.expected_draft_hash ? String(args.expected_draft_hash) : null,
              kind: entry.kind,
              summary: entry.summary,
              body: entry.body,
              findings: entry.findings,
              vendorVerified: false,
              provenance: 'relayed_by_orchestrator',
              externalMetadata: entry.externalMetadata,
            },
            postNow,
          ),
        );
        const activeChairLease = council.assignments.find((a) => a.seatId === council.chairSeatId && a.status === 'active');
        const newChairLease = council.assignments.find((a) => a.seatId === council.chairSeatId && a.status === 'active' && !prevActiveChairIds.has(a.id));
        return {
          result: { importedCount: results.length, acceptedCount: results.filter((r) => r.accepted).length, assurance: getAssuranceSummary(council), results },
          prevStatus,
          newChairLeaseId: newChairLease?.id ?? null,
          activeChairLeaseId: activeChairLease?.id ?? null,
        };
      }

      const rawKind = String(args.kind ?? '');
      if (!['proposal', 'critique', 'sign_off', 'answer'].includes(rawKind)) {
        throw new ProtocolError('INVALID_KIND', `Unsupported contribution kind '${rawKind}'.`);
      }
      if (rawProvenance === 'relayed_by_orchestrator' && rawKind === 'sign_off') {
        throw new ProtocolError('INVALID_KIND', 'Relayed contributions cannot submit sign_off on behalf of a seated reviewer.');
      }
      if (typeof args.summary !== 'string' || typeof args.body !== 'string') {
        throw new ProtocolError('EMPTY_CONTRIBUTION', 'Contribution summary and body must be non-empty strings.');
      }
      if (args.artifact_html !== undefined && typeof args.artifact_html !== 'string') {
        throw new ProtocolError('INVALID_ARTIFACT_HTML', 'artifact_html must be a string when provided.');
      }
      if (args.findings !== undefined && !Array.isArray(args.findings)) {
        throw new ProtocolError('INVALID_INPUT', 'findings must be an array when provided.');
      }
      if (rawProvenance === 'relayed_by_orchestrator') {
        assertRelaySafe(
          { summary: args.summary, body: args.body, artifact_html: args.artifact_html, findings: args.findings, external_metadata: baseExtMeta },
          args.acknowledgment_hash,
        );
      }
      const rollbackSeatChange =
        rawProvenance === 'relayed_by_orchestrator'
          ? null
          : ensureOwnerSeatIfNeeded(council, authCtx, effectiveSeatId, isCollisionAlias, initialSeatCursor);
      // Bind vendor verification strictly to this submitted contribution (never retroactively upgrading earlier unverified posts).
      // Server-issued per-seat tokens are owner-attested at issuance; OAuth and owner tokens require council:vendor_verified.
      const seatedRecord = council.seats.find((s) => s.seatId === effectiveSeatId);
      const normAuthVendor = normalizeVendor(authCtx.vendor);
      const tokenAttestsVendor = !requiresVendorAttestation(authCtx) || authCtx.scopes.includes('council:vendor_verified');
      const ollamaModelAttested =
        normAuthVendor !== 'ollama' ||
        (Boolean(seatedRecord) &&
          authCtx.modelId.trim().toLowerCase() === seatedRecord!.modelId.trim().toLowerCase() &&
          !['', 'vendor-managed', 'default'].includes(authCtx.modelId.trim().toLowerCase()));
      const contributionVendorVerified =
        rawProvenance === undefined &&
        Boolean(seatedRecord) &&
        !authCtx.isGlobalAdmin &&
        tokenAttestsVendor &&
        ollamaModelAttested &&
        normAuthVendor !== 'custom' &&
        normalizeVendor(seatedRecord!.vendor) === normAuthVendor;

      // Server-enforced identity: ALWAYS use server-resolved seatId (never prompt-supplied seat name)
      let result: ReturnType<typeof submitContribution>;
      try {
        result = submitContribution(
          council,
          {
            seatId: effectiveSeatId,
            assignmentId: args.assignment_id ? String(args.assignment_id) : undefined,
            expectedBriefRevision: expectedBriefRev,
            expectedDraftHash: args.expected_draft_hash ? String(args.expected_draft_hash) : null,
            kind: rawKind as 'proposal' | 'critique' | 'sign_off' | 'answer',
            summary: args.summary,
            body: args.body,
            ...(typeof args.artifact_html === 'string' && args.artifact_html.trim() ? { artifactHtml: args.artifact_html } : {}),
            findings: Array.isArray(args.findings) ? (args.findings as FindingInput[]) : undefined,
            vendorVerified: contributionVendorVerified,
            ...(rawProvenance ? { provenance: rawProvenance } : {}),
            ...(baseExtMeta ? { externalMetadata: baseExtMeta } : {}),
          },
          postNow,
        );
      } catch (err) {
        rollbackSeatChange?.();
        throw err;
      }
      if (result.stale) rollbackSeatChange?.();
      const newChairLease = council.assignments.find((a) => a.seatId === council.chairSeatId && a.status === 'active' && !prevActiveChairIds.has(a.id));
      const activeChairLease = council.assignments.find((a) => a.seatId === council.chairSeatId && a.status === 'active');
      return { result, prevStatus, newChairLeaseId: newChairLease?.id ?? null, activeChairLeaseId: activeChairLease?.id ?? null };
    },
    () => (authCtx.assignmentId && authCtx.tokenId ? authCtx.tokenId : undefined),
  );

  if (outcome.value.prevStatus === 'round1_blind' && outcome.council.status === 'synthesizing') {
    await ctx.safeDispatchWake({
      eventType: 'council.round_opened',
      council: outcome.council,
      targetSeats: [outcome.council.chairSeatId],
      detail: `Round 1 auto-unsealed on ${outcome.council.id}. Synthesize Draft v1.`,
      idempotencySalt: outcome.value.activeChairLeaseId ? `chair:${outcome.value.activeChairLeaseId}` : undefined,
    });
    ctx.onHostedCloudTrigger?.(outcome.council);
  } else if (
    (outcome.council.status === 'revising' || outcome.council.status === 'degraded') &&
    outcome.value.activeChairLeaseId &&
    (outcome.value.newChairLeaseId || outcome.value.prevStatus === 'critiquing')
  ) {
    await ctx.safeDispatchWake({
      eventType: 'council.round_opened',
      council: outcome.council,
      targetSeats: [outcome.council.chairSeatId],
      detail: `Critique feedback ready on ${outcome.council.id}; chair revision ready.`,
      idempotencySalt: `chair:${outcome.value.activeChairLeaseId}`,
    });
    ctx.onHostedCloudTrigger?.(outcome.council);
  }

  return { handled: true, payload: outcome.value.result };
}
