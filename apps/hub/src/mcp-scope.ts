import {
  isAssignmentCurrentlyActive,
  isSeatVendorVerified,
  normalizeVendor,
  ProtocolError,
  type Council,
} from '@councilit/shared';
import type { AuthContext } from './auth.js';

// OAuth-issued tokens carry an approver-typed seat name, so (like owner tokens) they need council:vendor_verified to act as a verified seat.
export function requiresVendorAttestation(auth: AuthContext): boolean {
  return auth.isOwner || auth.scopes.includes('council:oauth');
}

function canUpgradeUnverifiedSeat(
  council: Council,
  existing: Council['seats'][number],
  auth: AuthContext,
): boolean {
  const existingVendor = normalizeVendor(existing.vendor);
  const authVendor = normalizeVendor(auth.vendor);
  if (auth.isGlobalAdmin || !auth.scopes.includes('council:vendor_verified') || authVendor === 'custom') {
    return false;
  }
  return existingVendor === 'custom' || (existingVendor === authVendor && !isSeatVendorVerified(council, existing));
}

function hasSeatVerifiedData(council: Council, existing: Council['seats'][number]): boolean {
  return (
    isSeatVendorVerified(council, existing) ||
    council.contributions.some((c) => !c.stale && c.seatId === existing.seatId && c.vendorVerified === true) ||
    council.drafts.some((d) => d.chairSeatId === existing.seatId && d.chairVendorVerified === true)
  );
}

function hasUnverifiedSeatCollision(council: Council, auth: AuthContext): boolean {
  if (auth.isGlobalAdmin || !requiresVendorAttestation(auth)) return false;
  const existing = council.seats.find((s) => s.seatId === auth.seatId);
  if (!existing) return false;
  if (canUpgradeUnverifiedSeat(council, existing, auth)) return false;
  if (hasSeatVerifiedData(council, existing) && !auth.scopes.includes('council:vendor_verified')) return true;
  return normalizeVendor(existing.vendor) !== normalizeVendor(auth.vendor);
}

function collisionAliasSeatId(auth: AuthContext): string | null {
  return auth.tokenId ? `oauth_alias:${auth.tokenId}` : null;
}

function aliasMatchesToken(council: Council, seat: Council['seats'][number], auth: AuthContext): boolean {
  const normAuthVendor = normalizeVendor(auth.vendor);
  const attested = auth.scopes.includes('council:vendor_verified') && normAuthVendor !== 'custom';
  if (attested) {
    return normalizeVendor(seat.vendor) === normAuthVendor && isSeatVendorVerified(council, seat);
  }
  return normalizeVendor(seat.vendor) === 'custom' && !isSeatVendorVerified(council, seat);
}

export function resolvePostSeat(council: Council, auth: AuthContext): { seatId: string; isCollisionAlias: boolean } {
  if (hasUnverifiedSeatCollision(council, auth)) {
    const aliasId = collisionAliasSeatId(auth);
    if (aliasId) {
      const existingAlias = council.seats.find((s) => s.seatId === aliasId);
      if (existingAlias && !aliasMatchesToken(council, existingAlias, auth)) {
        throw new ProtocolError('VENDOR_MISMATCH', `Cannot bind OAuth token to mismatched seat '${aliasId}'.`);
      }
      return { seatId: aliasId, isCollisionAlias: true };
    }
  }
  return { seatId: auth.seatId, isCollisionAlias: false };
}

export function resolveReadSeat(council: Council, auth: AuthContext): { seatId: string; allowUnseatedObserver: boolean } {
  if (hasUnverifiedSeatCollision(council, auth)) {
    const aliasId = collisionAliasSeatId(auth);
    if (aliasId) {
      const existingAlias = council.seats.find((s) => s.seatId === aliasId);
      if (existingAlias && aliasMatchesToken(council, existingAlias, auth)) {
        return { seatId: aliasId, allowUnseatedObserver: false };
      }
    }
    return { seatId: `observer:${auth.tokenId ?? auth.seatId}`, allowUnseatedObserver: true };
  }
  if (council.seats.some((s) => s.seatId === auth.seatId)) {
    return { seatId: auth.seatId, allowUnseatedObserver: false };
  }
  if (auth.isGlobalAdmin) {
    return { seatId: auth.seatId, allowUnseatedObserver: true };
  }
  if (auth.isOwner) {
    return { seatId: auth.seatId, allowUnseatedObserver: true };
  }
  return { seatId: auth.seatId, allowUnseatedObserver: false };
}

export function assertSeatVendorMatches(council: Council, auth: AuthContext, mode: 'read' | 'write' = 'write'): void {
  if (auth.isGlobalAdmin) return;
  const existing = council.seats.find((s) => s.seatId === auth.seatId);
  if (!existing) return;
  const authVendor = normalizeVendor(auth.vendor);
  const existingVendor = normalizeVendor(existing.vendor);
  if (
    mode === 'write' &&
    requiresVendorAttestation(auth) &&
    hasSeatVerifiedData(council, existing) &&
    !auth.scopes.includes('council:vendor_verified')
  ) {
    throw new ProtocolError('VENDOR_MISMATCH', `Unattested OAuth token cannot write as vendor-verified seat '${existing.seatId}'.`);
  }
  if (existingVendor !== authVendor) {
    // Preserve access for legacy non-owner seat tokens issued without an explicit vendor ('custom').
    // contributionVendorVerified / chairVendorVerified still require a non-custom verified vendor match.
    if (!requiresVendorAttestation(auth) && authVendor === 'custom') return;
    // Allow legacy custom seats to transition to an owner-attested vendor.
    if (canUpgradeUnverifiedSeat(council, existing, auth)) return;
    if (mode === 'read' && auth.isOwner) return;
    throw new ProtocolError('VENDOR_MISMATCH', `Authenticated vendor '${authVendor}' does not match seated '${existing.seatId}'.`);
  }
}

export function upgradeLegacyCustomSeatWithRollback(council: Council, auth: AuthContext): (() => void) | null {
  if (auth.isGlobalAdmin) return null;
  const existing = council.seats.find((s) => s.seatId === auth.seatId);
  if (!existing) return null;
  if (!canUpgradeUnverifiedSeat(council, existing, auth)) return null;

  const prevVendor = existing.vendor;
  const prevVendorVerified = existing.vendorVerified;
  const metrics = council.seatMetrics[existing.seatId];
  const prevMetricsVendor = metrics?.vendor;
  const pinnedContribs: Council['contributions'] = [];
  const pinnedDrafts: Council['drafts'] = [];

  for (const c of council.contributions) {
    if (c.seatId === existing.seatId && c.vendorVerified === undefined) {
      c.vendorVerified = false;
      pinnedContribs.push(c);
    }
  }
  for (const d of council.drafts) {
    if (d.chairSeatId === existing.seatId && d.chairVendorVerified === undefined) {
      d.chairVendorVerified = false;
      pinnedDrafts.push(d);
    }
  }

  const authVendor = normalizeVendor(auth.vendor);
  existing.vendor = authVendor;
  existing.vendorVerified = true;
  if (metrics) metrics.vendor = authVendor;

  return () => {
    existing.vendor = prevVendor;
    existing.vendorVerified = prevVendorVerified;
    if (metrics && prevMetricsVendor !== undefined) metrics.vendor = prevMetricsVendor;
    for (const c of pinnedContribs) c.vendorVerified = undefined;
    for (const d of pinnedDrafts) d.chairVendorVerified = undefined;
  };
}

export function ensureOwnerSeatIfNeeded(
  council: Council,
  auth: AuthContext,
  targetSeatId = auth.seatId,
  isCollisionAlias = false,
  initialCursor = 0,
): (() => void) | null {
  if (!isCollisionAlias) {
    assertSeatVendorMatches(council, auth);
  }
  if (auth.isGlobalAdmin) return null;
  const existing = council.seats.find((s) => s.seatId === targetSeatId);
  if (existing) {
    if (isCollisionAlias) {
      if (!aliasMatchesToken(council, existing, auth)) {
        throw new ProtocolError('VENDOR_MISMATCH', `Cannot bind OAuth token to mismatched seat '${targetSeatId}'.`);
      }
      return null;
    }
    return upgradeLegacyCustomSeatWithRollback(council, auth);
  }
  if (!auth.isOwner) return null;
  if (!targetSeatId || (!isCollisionAlias && targetSeatId.includes(':'))) {
    throw new ProtocolError('INVALID_SEAT_ID', 'Seat ID must be non-empty and must not contain ":".');
  }

  const normAuthVendor = normalizeVendor(auth.vendor);
  const tokenAttestsVendor = auth.scopes.includes('council:vendor_verified') && normAuthVendor !== 'custom';
  const authVendor = isCollisionAlias ? (tokenAttestsVendor ? normAuthVendor : 'custom') : normAuthVendor;
  const nextIdx = Object.keys(council.anonMap).length;
  const letter = String.fromCharCode(65 + (nextIdx % 26));
  council.seats.push({
    seatId: targetSeatId,
    displayName: isCollisionAlias
      ? tokenAttestsVendor
        ? `${auth.seatId} (${authVendor})`
        : `${auth.seatId} (unverified)`
      : targetSeatId,
    vendor: authVendor,
    vendorVerified: tokenAttestsVendor,
    modelId: auth.modelId,
    wakeMode: 'manual',
    role: 'proposer',
    leaseSeconds: 600,
  });
  council.seatCursors[targetSeatId] = initialCursor;
  council.anonMap[targetSeatId] = `Proposal ${letter}`;
  council.seatMetrics[targetSeatId] = {
    councilId: council.id,
    seatId: targetSeatId,
    vendor: authVendor,
    modelId: auth.modelId,
    category: council.category,
    wakeMode: 'manual',
    latencyMs: null,
    costUsd: 0,
    costAcus: 0,
    timedOut: false,
    citationsChecked: 0,
    citationsPassed: 0,
    p0Raised: 0,
    p0Accepted: 0,
    p1Raised: 0,
    p1Accepted: 0,
    soloCatches: 0,
    blindWinner: false,
  };
  return () => {
    council.seats = council.seats.filter((s) => s.seatId !== targetSeatId);
    delete council.seatCursors[targetSeatId];
    delete council.anonMap[targetSeatId];
    delete council.seatMetrics[targetSeatId];
  };
}

export function checkRoomScope(auth: AuthContext, council: Council, mode: 'read' | 'write' | 'post' | 'owner_control' = 'write'): void {
  if (!auth.isGlobalAdmin && auth.seatId.includes(':')) {
    throw new ProtocolError('INVALID_SEAT_ID', 'Authenticated seat ID must not contain ":".');
  }
  if (council.workspaceId !== auth.workspaceId && !auth.isGlobalAdmin) {
    throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Token is not authorized for this workspace.');
  }
  if (auth.councilId && auth.councilId !== council.id) {
    throw new ProtocolError('FORBIDDEN_ROOM', 'Room-scoped token cannot access other councils.');
  }
  if (auth.councilId === null && !auth.isOwner && auth.scopes.includes('council:chair') && council.chairSeatId !== auth.seatId) {
    throw new ProtocolError('FORBIDDEN_ROOM', 'Chair token is restricted to councils it chairs.');
  }
  if (!auth.isOwner && !council.seats.some((s) => s.seatId === auth.seatId)) {
    throw new ProtocolError('FORBIDDEN_SEAT', `Seat '${auth.seatId}' is not seated on council ${council.id}.`);
  }
  if (auth.assignmentId) {
    const bound = council.assignments.find((a) => a.id === auth.assignmentId && a.seatId === auth.seatId);
    const chairDegradedOk = council.status === 'degraded' && auth.scopes.includes('council:chair') && auth.seatId === council.chairSeatId && (bound?.phase === 'synthesizing' || bound?.phase === 'revising');
    if (!bound || (bound.phase !== council.status && !chairDegradedOk) || bound.briefRevision !== council.briefRevision || !isAssignmentCurrentlyActive(council, bound)) {
      throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn token assignment is no longer active.');
    }
  }
  if (mode === 'post' && hasUnverifiedSeatCollision(council, auth) && collisionAliasSeatId(auth)) {
    return;
  }
  if (mode !== 'owner_control') {
    assertSeatVendorMatches(council, auth, mode === 'read' ? 'read' : 'write');
  }
}
