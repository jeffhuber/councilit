import { normalizeVendor, ProtocolError, type Project, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';

export const CURRENT_SCHEMA_VERSION = '017_m13_global_leaderboard_opt_in';

export interface WorkspaceRecord {
  id: WorkspaceId;
  displayName: string;
}

export async function applyProjectDefaults(
  store: { getProject(id: string): Promise<Project | null> },
  workspaceId: WorkspaceId,
  rawProjectId: unknown,
  rawProblem: unknown,
  rawConstraints: unknown,
): Promise<{ projectId: string | null; problem?: string; constraints?: string[] }> {
  if (rawProjectId === undefined || rawProjectId === null || rawProjectId === '') return { projectId: null };
  if (typeof rawProjectId !== 'string' || !rawProjectId.trim()) {
    throw new ProtocolError('INVALID_PROJECT_ID', 'projectId must be a non-empty string.');
  }
  const project = await store.getProject(rawProjectId.trim());
  if (!project) throw new ProtocolError('PROJECT_NOT_FOUND', `Project '${rawProjectId}' not found.`);
  if (project.workspaceId !== workspaceId) {
    throw new ProtocolError('PROJECT_WORKSPACE_MISMATCH', 'Project belongs to a different workspace.');
  }
  const problemText = typeof rawProblem === 'string' ? rawProblem.trim() : '';
  if (problemText.length < 5) {
    throw new ProtocolError('INVALID_PROBLEM', 'Problem description must be at least 5 characters.');
  }
  if (rawConstraints !== undefined && (!Array.isArray(rawConstraints) || !rawConstraints.every((c) => typeof c === 'string'))) {
    throw new ProtocolError('INVALID_CONSTRAINTS', 'constraints must be an array of strings.');
  }
  const seen = new Set<string>();
  const constraints = [...project.defaultConstraints, ...(Array.isArray(rawConstraints) ? (rawConstraints as string[]) : [])].filter((s) => {
    const t = s.trim();
    if (!t || seen.has(t)) return false;
    seen.add(t);
    return true;
  });
  const problem =
    project.defaultContext && !problemText.includes(project.defaultContext)
      ? `[Project Context: ${project.name}]\n${project.defaultContext}\n\n${problemText}`
      : undefined;
  return { projectId: project.id, ...(problem ? { problem } : {}), constraints };
}

export interface SeatTokenRecord {
  id: string;
  tokenHash: string;
  workspaceId: WorkspaceId;
  councilId: string | null; // null = workspace-wide (owner/chair), string = strictly room-scoped
  seatId: string;
  vendor: string;
  modelId: string;
  scopes: string[];
  assignmentId?: string | null;
  expiresAt?: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export type ChairTokenReadiness =
  | 'workspace_chair_active'
  | 'room_scoped_chair_active'
  | 'room_scoped_other_only'
  | 'vendor_unverified_only'
  | 'missing';

export interface ChairTokenProbeOptions {
  councilId?: string | null;
  requiredVendor?: string | null;
}

export function classifyChairTokens(
  tokens: Array<{ councilId: string | null; scopes: string[]; vendor: string }>,
  opts?: ChairTokenProbeOptions,
): ChairTokenReadiness {
  const reqVendor = opts?.requiredVendor ? normalizeVendor(opts.requiredVendor) : null;
  const councilId = opts?.councilId ?? null;
  let hasRoomMatch = false;
  let hasRoomOther = false;
  let hasVendorMismatch = false;
  for (const t of tokens) {
    if (!t.scopes.includes('council:chair')) continue;
    const vendorOk = !reqVendor || (t.scopes.includes('council:vendor_verified') && normalizeVendor(t.vendor) === reqVendor);
    if (t.councilId === null) {
      if (vendorOk) return 'workspace_chair_active';
      hasVendorMismatch = true;
    } else if (councilId && t.councilId === councilId) {
      if (vendorOk) hasRoomMatch = true;
      else hasVendorMismatch = true;
    } else {
      hasRoomOther = true;
    }
  }
  if (hasRoomMatch) return 'room_scoped_chair_active';
  if (hasVendorMismatch) return 'vendor_unverified_only';
  return hasRoomOther ? 'room_scoped_other_only' : 'missing';
}

export function isTokenExpired(t: SeatTokenRecord): boolean {
  if (!t.expiresAt) return false;
  const exp = Date.parse(t.expiresAt);
  return !Number.isFinite(exp) || exp <= Date.now();
}

export interface Sep3415Subscription {
  id: string;
  workspaceId: WorkspaceId;
  councilId: string | null;
  seatId: string;
  tokenId?: string | null;
  isAdmin?: boolean;
  eventTypes: string[];
  webhookUrl: string;
  signingSecret: string;
  active: boolean;
  createdAt: string;
}

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export interface OAuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  seatId: string;
  vendor: string;
  workspaceId: WorkspaceId;
  scopes: string[];
  expiresAt: string;
}

export type CookieSessionAuthMethod = 'google' | 'magic_link' | 'bootstrap';
export interface MagicLinkTokenRecord { tokenHash: string; email: string; purpose: 'login'; inviteCodeHash?: string | null; expiresAt: string; createdAt: string; }
export interface HubBootstrapStateRecord { ownerEmail: string; ownerName: string; bootstrappedAt: string; }
export interface BetaInviteRecord {
  id: string; codeHash: string; label: string; maxUses: number; usedCount: number;
  maxCouncils: number; creditCapUsd: number; perCouncilCapUsd: number;
  createdBy: string; expiresAt: string | null; revokedAt: string | null; createdAt: string;
}
export interface ProvisionUserInput {
  email: string; displayName: string; inviteCodeHash?: string | null; allowOpenBeta?: boolean;
  defaultQuota: { maxCouncils: number; creditCapUsd: number; perCouncilCapUsd: number };
}
export interface UserQuotaRecord {
  email: string; workspaceId: WorkspaceId | null; inviteId: string | null;
  maxCouncils: number; creditCapUsd: number; perCouncilCapUsd: number;
  councilsUsed: number; spendUsd: number; createdAt: string; updatedAt: string;
}
export type QuotaReserveOutcome =
  | { ok: true; quota: UserQuotaRecord | null; reserved: boolean }
  | { ok: false; code: 'quota_councils_exhausted' | 'quota_credit_exhausted' | 'rate_limited_concurrent' | 'rate_limited_hourly'; quota: UserQuotaRecord };

export interface UserSessionRecord {
  id: string;
  email: string;
  name: string;
  picture: string | null;
  allowedWorkspaces: WorkspaceId[];
  finalizeWorkspaces?: WorkspaceId[];
  isAdmin: boolean;
  authMethod?: CookieSessionAuthMethod;
  expiresAt: string;
  createdAt: string;
}

export interface UserAccessOpts {
  revokeSessions?: boolean;
  actorAllowedWorkspaces?: WorkspaceId[];
  envFallbackWorkspaces?: WorkspaceId[];
  envFallbackFinalizeWorkspaces?: WorkspaceId[];
  envFallbackIsAdmin?: boolean;
}
export interface UserAccessRecord {
  email: string;
  displayName: string;
  allowedWorkspaces: WorkspaceId[];
  finalizeWorkspaces?: WorkspaceId[];
  isAdmin: boolean;
  createdAt: string;
  updatedAt: string;
}

export function normalizeFinalizeSubset(finalize: WorkspaceId[] | undefined, allowed: WorkspaceId[]): WorkspaceId[] {
  if (!Array.isArray(finalize) || finalize.length === 0) return [];
  const out: WorkspaceId[] = [];
  for (const ws of finalize) {
    if (allowed.includes(ws) && !out.includes(ws)) out.push(ws);
  }
  return out;
}

export interface RunnerPairingCodeRecord { codeHash: string; workspaceId: WorkspaceId; createdBy: string; expiresAt: string; createdAt: string; }
export interface RunnerTokenRecord { id: string; tokenHash: string; workspaceId: WorkspaceId; label: string; createdBy: string; revokedAt: string | null; lastSeenAt: string | null; createdAt: string; }
export interface WorkspaceSettingsRecord {
  workspaceId: WorkspaceId;
  anthropicModel: string | null;
  openaiModel: string | null;
  geminiModel: string | null;
  shareGlobalLeaderboard?: boolean;
  updatedBy: string;
  updatedAt: string;
}
export interface WorkspaceGoogleDocsAuthRecord { workspaceId: WorkspaceId; accountEmail: string; encryptedRefreshToken: string; folderId: string | null; connectedBy: string; updatedAt: string; }

export interface ShareLinkRecord { id: string; tokenHash: string; councilId: string; workspaceId: WorkspaceId; mode: 'executive' | 'dossier'; createdBy: string; expiresAt: string; revokedAt: string | null; createdAt: string; }
export type EmailIntakeJobStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'blocked_pii';
export interface EmailIntakeJobRecord {
  id: string; providerMessageId: string; councilId: string | null; workspaceId: WorkspaceId;
  senderEmail: string; recipientAlias: string; replySubject: string; inReplyTo: string | null;
  status: EmailIntakeJobStatus; error: string | null; createdAt: string; sentAt: string | null;
}
export interface PushSubscriptionRecord {
  id: string; userEmail: string; workspaceId: WorkspaceId; endpoint: string; p256dh: string; authSecret: string; createdAt: string;
}

export interface CouncilFileOps {
  added?: StoredAttachmentFile[];
  deletedIds?: string[];
}
