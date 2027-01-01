import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { formatWorkspaceLabel, normalizeVendor, ProtocolError, type AllowedAttachmentMime, type Council, type Project, type ProjectColor, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';

export const CURRENT_SCHEMA_VERSION = '017_m13_global_leaderboard_opt_in';

export interface WorkspaceRecord {
  id: WorkspaceId;
  displayName: string;
}

export async function applyProjectDefaults(
  store: CouncilStore,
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

function classifyChairTokens(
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

function isTokenExpired(t: SeatTokenRecord): boolean {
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

function normalizeFinalizeSubset(finalize: WorkspaceId[] | undefined, allowed: WorkspaceId[]): WorkspaceId[] {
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

export interface CouncilStore {
  init(): Promise<void>;
  getSchemaVersion(): Promise<string>;
  listWorkspaces(): Promise<WorkspaceRecord[]>;
  ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void>;
  createWorkspaceIfAbsent(
    workspace: WorkspaceRecord,
    grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): Promise<boolean>;
  deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'>;
  createCouncilIfAbsent(
    council: Council,
    eventType?: string,
    actorSeatId?: string,
    attachmentFiles?: StoredAttachmentFile[],
  ): Promise<boolean>;
  saveCouncil(council: Council, eventType?: string, actorSeatId?: string): Promise<void>;
  saveCouncilIfUnchanged(
    council: Council,
    expectedUpdatedAt: string,
    expectedNextCursor: number,
    eventType?: string,
    actorSeatId?: string,
    consumeTokenId?: string,
    fileOps?: CouncilFileOps,
  ): Promise<boolean>;
  getCouncil(id: string): Promise<Council | null>;
  listCouncils(workspaceId?: WorkspaceId): Promise<Council[]>;
  listActiveCouncils(): Promise<Council[]>;
  countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number>;
  createProject(project: Project): Promise<void>;
  updateProject(project: Project, expectedUpdatedAt?: string): Promise<boolean>;
  deleteProject(id: string): Promise<boolean>;
  getProject(id: string): Promise<Project | null>;
  listProjects(workspaceId?: WorkspaceId): Promise<Project[]>;
  saveToken(record: SeatTokenRecord): Promise<void>;
  findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null>;
  findTokenById(id: string): Promise<SeatTokenRecord | null>;
  getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness>;
  revokeToken(id: string): Promise<void>;
  revokeTokensByAssignment(assignmentId: string): Promise<void>;
  saveOAuthClient(client: OAuthClientRecord): Promise<void>;
  findOAuthClient(clientId: string): Promise<OAuthClientRecord | null>;
  saveOAuthCode(code: OAuthCodeRecord): Promise<void>;
  consumeOAuthCode(
    code: string,
    expected?: { clientId: string; redirectUri: string; codeChallenge: string },
  ): Promise<OAuthCodeRecord | null>;
  saveUserSession(session: UserSessionRecord): Promise<void>;
  addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void>;
  findUserSession(id: string): Promise<UserSessionRecord | null>;
  deleteUserSession(id: string): Promise<void>;
  deleteUserSessionsByEmail(email: string): Promise<string[]>;
  listUserAccess(): Promise<UserAccessRecord[]>;
  countUserAccess(): Promise<number>;
  getUserAccess(email: string): Promise<UserAccessRecord | null>;
  upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]>;
  deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }>;
  getBootstrapState(): Promise<HubBootstrapStateRecord | null>;
  completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null>;
  saveMagicLinkToken(record: MagicLinkTokenRecord): Promise<void>;
  consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null>;
  createBetaInvite(record: BetaInviteRecord): Promise<void>;
  listBetaInvites(): Promise<BetaInviteRecord[]>;
  revokeBetaInvite(id: string): Promise<boolean>;
  findActiveBetaInviteByCodeHash(codeHash: string): Promise<BetaInviteRecord | null>;
  provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null>;
  saveSubscription(sub: Sep3415Subscription): Promise<void>;
  listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]>;
  deleteSubscription(
    id: string,
    scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean },
  ): Promise<boolean>;
  getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null>;
  listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]>;
  saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean>;
  consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null>;
  saveRunnerToken(record: RunnerTokenRecord): Promise<void>;
  findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null>;
  listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]>;
  touchRunnerTokenLastSeen(id: string): Promise<void>;
  revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean>;
  getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null>;
  upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void>;
  setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void>;
  listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]>;
  saveShareLink(record: ShareLinkRecord): Promise<void>;
  findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null>;
  listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]>;
  revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean>;
  getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null>;
  upsertWorkspaceGoogleDocsAuth(record: WorkspaceGoogleDocsAuthRecord): Promise<void>;
  deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean>;
  getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null>;
  getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null>;
  createEmailIntakeJobIfAbsent(job: EmailIntakeJobRecord): Promise<boolean>;
  attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void>;
  deleteUnattachedEmailIntakeJob(jobId: string): Promise<void>;
  claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null>;
  markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error?: string | null): Promise<void>;
  savePushSubscription(record: PushSubscriptionRecord): Promise<boolean>;
  deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean>;
  listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]>;
  getUserQuota(email: string): Promise<UserQuotaRecord | null>;
  getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null>;
  upsertUserQuota(record: UserQuotaRecord): Promise<void>;
  reserveUserCouncilQuota(input: {
    email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number;
  }): Promise<QuotaReserveOutcome>;
  refundUserCouncilQuota(email: string): Promise<void>;
  claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'credit_cap'; limitUsd: number }>;
  settleHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number;
  }): Promise<void>;
  recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void>;
  getGlobalHostedSpendLast24h(): Promise<number>;
}

function hydrateCouncil(council: Council): Council {
  const copy = structuredClone(council);
  if (copy.paused && !copy.pausedAt) {
    copy.pausedAt = copy.updatedAt;
  }
  copy.archived = Boolean(copy.archived);
  copy.archivedAt = copy.archived ? (copy.archivedAt ?? copy.updatedAt) : null;
  copy.projectId = copy.projectId ?? null;
  return copy;
}

export class MemoryCouncilStore implements CouncilStore {
  private councils = new Map<string, Council>();
  private councilCreations: Array<{ actorSeatId: string; atMs: number }> = [];
  private projects = new Map<string, Project>();
  private tokens = new Map<string, SeatTokenRecord>();
  private oauthClients = new Map<string, OAuthClientRecord>();
  private oauthCodes = new Map<string, OAuthCodeRecord>();
  private userSessions = new Map<string, UserSessionRecord>();
  private userAccess = new Map<string, UserAccessRecord>();
  private subscriptions = new Map<string, Sep3415Subscription>();
  private attachmentFiles = new Map<string, StoredAttachmentFile>();
  private runnerPairingCodes = new Map<string, RunnerPairingCodeRecord>();
  private runnerTokens = new Map<string, RunnerTokenRecord>();
  private workspaceSettings = new Map<WorkspaceId, WorkspaceSettingsRecord>();
  private shareLinks = new Map<string, ShareLinkRecord>();
  private workspaceGoogleDocsAuth = new Map<WorkspaceId, WorkspaceGoogleDocsAuthRecord>();
  private workspaceDriveFolders = new Map<WorkspaceId, string | null>();
  private workspaceGoogleAccounts = new Map<WorkspaceId, string | null>();
  private emailIntakeJobs = new Map<string, EmailIntakeJobRecord>();
  private magicLinkTokens = new Map<string, MagicLinkTokenRecord>();
  private betaInvites = new Map<string, BetaInviteRecord>();
  private userQuotas = new Map<string, UserQuotaRecord>();
  private hostedSpendEvents = new Map<string, { id: string; workspaceId: WorkspaceId; councilId: string; costUsd: number; status: 'reserved' | 'settled'; atMs: number }>();
  private pushSubscriptions = new Map<string, PushSubscriptionRecord>();
  private workspaces = new Map<WorkspaceId, string>([['personal', 'Personal']]);
  private bootstrapState: HubBootstrapStateRecord | null = null;

  async init(): Promise<void> {}
  async getSchemaVersion(): Promise<string> {
    return CURRENT_SCHEMA_VERSION;
  }
  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    return [...this.workspaces.entries()]
      .sort(([a], [b]) => (a === 'personal' ? -1 : b === 'personal' ? 1 : a.localeCompare(b)))
      .map(([id, displayName]) => ({ id, displayName }));
  }
  async ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void> {
    for (const item of workspaces) {
      const id = typeof item === 'string' ? item : item.id;
      const displayName = typeof item === 'string' ? formatWorkspaceLabel(id) : (item.displayName.trim() || formatWorkspaceLabel(id));
      if (!this.workspaces.has(id)) this.workspaces.set(id, displayName);
    }
  }
  private hasWorkspaceInUse(id: WorkspaceId): boolean {
    if (this.workspaces.has(id) || this.workspaceSettings.has(id) || this.workspaceGoogleDocsAuth.has(id)) return true;
    for (const c of this.councils.values()) if (c.workspaceId === id) return true;
    for (const p of this.projects.values()) if (p.workspaceId === id) return true;
    for (const u of this.userAccess.values()) if (u.allowedWorkspaces.includes(id)) return true;
    for (const t of this.tokens.values()) if (t.workspaceId === id) return true;
    for (const t of this.runnerTokens.values()) if (t.workspaceId === id) return true;
    for (const r of this.runnerPairingCodes.values()) if (r.workspaceId === id) return true;
    for (const s of this.shareLinks.values()) if (s.workspaceId === id) return true;
    for (const p of this.pushSubscriptions.values()) if (p.workspaceId === id) return true;
    for (const e of this.emailIntakeJobs.values()) if (e.workspaceId === id) return true;
    return false;
  }
  async createWorkspaceIfAbsent(
    workspace: WorkspaceRecord,
    grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): Promise<boolean> {
    if (this.hasWorkspaceInUse(workspace.id)) return false;
    if (grantToOwner) {
      const norm = grantToOwner.email.trim().toLowerCase();
      const existing = this.userAccess.get(norm);
      if (existing && (!existing.isAdmin || existing.allowedWorkspaces.length === 0)) {
        throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
      }
      const baseWs = existing?.allowedWorkspaces ?? grantToOwner.fallbackWorkspaces;
      if (baseWs.length === 0) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
      const nextWs = baseWs.includes(workspace.id) ? [...baseWs] : [...baseWs, workspace.id];
      const now = new Date().toISOString();
      this.workspaces.set(workspace.id, workspace.displayName.trim() || formatWorkspaceLabel(workspace.id));
      this.userAccess.set(norm, {
        email: norm, displayName: existing?.displayName ?? grantToOwner.displayName,
        allowedWorkspaces: nextWs, isAdmin: true,
        createdAt: existing?.createdAt ?? now, updatedAt: now,
      });
      return true;
    }
    this.workspaces.set(workspace.id, workspace.displayName.trim() || formatWorkspaceLabel(workspace.id));
    return true;
  }
  async deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'> {
    if (id === 'personal') return 'not_empty';
    if (!this.workspaces.has(id)) return 'not_found';
    if (this.workspaceSettings.has(id) || this.workspaceGoogleDocsAuth.has(id)) return 'not_empty';
    for (const c of this.councils.values()) if (c.workspaceId === id) return 'not_empty';
    for (const p of this.projects.values()) if (p.workspaceId === id) return 'not_empty';
    for (const u of this.userAccess.values()) if (u.allowedWorkspaces.includes(id)) return 'not_empty';
    for (const s of this.userSessions.values()) if (s.allowedWorkspaces.includes(id)) return 'not_empty';
    for (const t of this.tokens.values()) if (t.workspaceId === id) return 'not_empty';
    for (const o of this.oauthCodes.values()) if (o.workspaceId === id) return 'not_empty';
    for (const s of this.subscriptions.values()) if (s.workspaceId === id) return 'not_empty';
    for (const r of this.runnerTokens.values()) if (r.workspaceId === id) return 'not_empty';
    for (const r of this.runnerPairingCodes.values()) if (r.workspaceId === id) return 'not_empty';
    for (const s of this.shareLinks.values()) if (s.workspaceId === id) return 'not_empty';
    for (const e of this.emailIntakeJobs.values()) if (e.workspaceId === id) return 'not_empty';
    for (const p of this.pushSubscriptions.values()) if (p.workspaceId === id) return 'not_empty';
    for (const q of this.userQuotas.values()) if (q.workspaceId === id) return 'not_empty';
    for (const e of this.hostedSpendEvents.values()) if (e.workspaceId === id) return 'not_empty';
    this.workspaces.delete(id);
    return 'deleted';
  }

  private assertValidProjectRef(council: Council): void {
    if (!council.projectId) return;
    const project = this.projects.get(council.projectId);
    if (!project) throw new ProtocolError('PROJECT_NOT_FOUND', `Project '${council.projectId}' does not exist.`);
    if (project.workspaceId !== council.workspaceId) {
      throw new ProtocolError('PROJECT_WORKSPACE_MISMATCH', 'Project belongs to a different workspace.');
    }
  }

  async createCouncilIfAbsent(
    council: Council,
    _eventType?: string,
    actorSeatId = 'owner',
    attachmentFiles: StoredAttachmentFile[] = [],
  ): Promise<boolean> {
    if (this.councils.has(council.id)) return false;
    this.assertValidProjectRef(council);
    if (!this.workspaces.has(council.workspaceId)) {
      this.workspaces.set(council.workspaceId, formatWorkspaceLabel(council.workspaceId));
    }
    this.councils.set(council.id, structuredClone(council));
    this.councilCreations.push({ actorSeatId, atMs: Date.now() });
    for (const file of attachmentFiles) {
      this.attachmentFiles.set(`${file.councilId}:${file.id}`, { ...file, dataBytes: Buffer.from(file.dataBytes) });
    }
    return true;
  }

  async saveCouncil(council: Council): Promise<void> {
    this.assertValidProjectRef(council);
    this.councils.set(council.id, structuredClone(council));
  }

  async saveCouncilIfUnchanged(
    council: Council,
    expectedUpdatedAt: string,
    expectedNextCursor: number,
    _eventType?: string,
    _actorSeatId?: string,
    consumeTokenId?: string,
    fileOps?: CouncilFileOps,
  ): Promise<boolean> {
    const existing = this.councils.get(council.id);
    if (!existing || existing.updatedAt !== expectedUpdatedAt || existing.nextCursor !== expectedNextCursor) return false;
    this.assertValidProjectRef(council);
    const deletedSet = new Set(fileOps?.deletedIds ?? []);
    const batchIds = new Set<string>();
    for (const file of fileOps?.added ?? []) {
      if (file.councilId !== council.id || file.workspaceId !== council.workspaceId) {
        throw new ProtocolError('INVALID_ATTACHMENT', `Attachment '${file.id}' does not match council ${council.id}/${council.workspaceId}.`);
      }
      if (batchIds.has(file.id) || (!deletedSet.has(file.id) && this.attachmentFiles.has(`${council.id}:${file.id}`))) {
        throw new ProtocolError('DUPLICATE_ATTACHMENT_ID', `Attachment '${file.id}' already exists on council ${council.id}.`);
      }
      batchIds.add(file.id);
    }
    if (consumeTokenId) {
      let target: SeatTokenRecord | undefined;
      for (const t of this.tokens.values()) if (t.id === consumeTokenId) { target = t; break; }
      if (!target || target.revokedAt || isTokenExpired(target)) {
        throw new ProtocolError('TOKEN_ALREADY_USED', 'Ephemeral turn token has already been consumed or expired.');
      }
      target.revokedAt = new Date().toISOString();
    }
    this.councils.set(council.id, structuredClone(council));
    for (const delId of fileOps?.deletedIds ?? []) {
      this.attachmentFiles.delete(`${council.id}:${delId}`);
    }
    for (const file of fileOps?.added ?? []) {
      this.attachmentFiles.set(`${council.id}:${file.id}`, { ...file, dataBytes: Buffer.from(file.dataBytes) });
    }
    return true;
  }

  async getCouncil(id: string): Promise<Council | null> {
    const c = this.councils.get(id);
    return c ? hydrateCouncil(c) : null;
  }

  async listCouncils(workspaceId?: WorkspaceId): Promise<Council[]> {
    return Array.from(this.councils.values())
      .filter((c) => !workspaceId || c.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => hydrateCouncil(c));
  }

  async countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number> {
    const sinceMs = Date.parse(sinceIso);
    return this.councilCreations.filter((c) => c.actorSeatId === actorSeatId && c.atMs >= sinceMs).length;
  }

  async listActiveCouncils(): Promise<Council[]> {
    const leaseStatuses = new Set(['round1_blind', 'synthesizing', 'critiquing', 'revising']);
    return Array.from(this.councils.values())
      .filter(
        (c) =>
          c.status !== 'accepted' &&
          c.status !== 'killed' &&
          !c.paused &&
          (leaseStatuses.has(c.status) || c.assignments.some((a) => a.status === 'active')),
      )
      .map((c) => hydrateCouncil(c));
  }

  async createProject(project: Project): Promise<void> {
    if (this.projects.has(project.id)) {
      throw new ProtocolError('PROJECT_EXISTS', `Project '${project.id}' already exists.`);
    }
    this.projects.set(project.id, structuredClone(project));
  }

  async updateProject(project: Project, expectedUpdatedAt?: string): Promise<boolean> {
    const existing = this.projects.get(project.id);
    if (!existing) return false;
    if (expectedUpdatedAt && existing.updatedAt !== expectedUpdatedAt) return false;
    this.projects.set(project.id, structuredClone(project));
    return true;
  }

  async deleteProject(id: string): Promise<boolean> {
    if (!this.projects.delete(id)) return false;
    const nowMs = Date.now();
    for (const c of this.councils.values()) {
      if (c.projectId === id) {
        c.projectId = null;
        const prevMs = Date.parse(c.updatedAt);
        c.updatedAt = new Date(Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs).toISOString();
        c.nextCursor += 1;
      }
    }
    return true;
  }

  async getProject(id: string): Promise<Project | null> {
    const p = this.projects.get(id);
    return p ? structuredClone(p) : null;
  }

  async listProjects(workspaceId?: WorkspaceId): Promise<Project[]> {
    return Array.from(this.projects.values())
      .filter((p) => !workspaceId || p.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((p) => structuredClone(p));
  }

  async saveToken(record: SeatTokenRecord): Promise<void> {
    if (record.assignmentId) {
      const now = new Date().toISOString();
      for (const t of this.tokens.values()) {
        if (t.assignmentId === record.assignmentId && !t.revokedAt) t.revokedAt = now;
      }
    }
    this.tokens.set(record.tokenHash, { ...record, assignmentId: record.assignmentId ?? null, expiresAt: record.expiresAt ?? null });
  }

  async findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null> {
    const t = this.tokens.get(tokenHash);
    if (!t || t.revokedAt || isTokenExpired(t)) return null;
    return { ...t };
  }

  async findTokenById(id: string): Promise<SeatTokenRecord | null> {
    for (const t of this.tokens.values()) {
      if (t.id === id && !t.revokedAt && !isTokenExpired(t)) return { ...t };
    }
    return null;
  }

  async getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness> {
    const active = [...this.tokens.values()].filter(
      (t) => !t.revokedAt && !isTokenExpired(t) && t.workspaceId === workspaceId && t.seatId === seatId,
    );
    return classifyChairTokens(active, opts);
  }

  async revokeToken(id: string): Promise<void> {
    for (const t of this.tokens.values()) {
      if (t.id === id) t.revokedAt = new Date().toISOString();
    }
  }

  async revokeTokensByAssignment(assignmentId: string): Promise<void> {
    const now = new Date().toISOString();
    for (const t of this.tokens.values()) {
      if (t.assignmentId === assignmentId && !t.revokedAt) t.revokedAt = now;
    }
  }

  async saveOAuthClient(client: OAuthClientRecord): Promise<void> {
    this.oauthClients.set(client.clientId, { ...client, redirectUris: [...client.redirectUris] });
  }

  async findOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    const c = this.oauthClients.get(clientId);
    return c ? { ...c, redirectUris: [...c.redirectUris] } : null;
  }

  async saveOAuthCode(code: OAuthCodeRecord): Promise<void> {
    const now = Date.now();
    for (const [key, existing] of this.oauthCodes.entries()) {
      if (Date.parse(existing.expiresAt) <= now) this.oauthCodes.delete(key);
    }
    this.oauthCodes.set(code.code, { ...code, scopes: [...code.scopes] });
  }

  async consumeOAuthCode(
    code: string,
    expected?: { clientId: string; redirectUri: string; codeChallenge: string },
  ): Promise<OAuthCodeRecord | null> {
    const entry = this.oauthCodes.get(code);
    if (!entry) return null;
    if (Date.parse(entry.expiresAt) <= Date.now()) {
      this.oauthCodes.delete(code);
      return null;
    }
    if (expected) {
      if (
        entry.clientId !== expected.clientId ||
        entry.redirectUri !== expected.redirectUri ||
        !entry.codeChallenge ||
        entry.codeChallenge !== expected.codeChallenge
      ) {
        return null;
      }
    }
    this.oauthCodes.delete(code);
    return { ...entry, scopes: [...entry.scopes] };
  }

  async saveUserSession(session: UserSessionRecord): Promise<void> {
    const now = Date.now();
    for (const [key, existing] of this.userSessions.entries()) {
      if (Date.parse(existing.expiresAt) <= now) this.userSessions.delete(key);
    }
    this.userSessions.set(session.id, { ...session, authMethod: session.authMethod ?? 'google', allowedWorkspaces: [...session.allowedWorkspaces] });
  }

  async findUserSession(id: string): Promise<UserSessionRecord | null> {
    const s = this.userSessions.get(id);
    if (!s) return null;
    if (Date.parse(s.expiresAt) <= Date.now()) {
      this.userSessions.delete(id);
      return null;
    }
    return { ...s, authMethod: s.authMethod ?? 'google', allowedWorkspaces: [...s.allowedWorkspaces] };
  }

  async deleteUserSession(id: string): Promise<void> { this.userSessions.delete(id); }
  async addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void> {
    const s = this.userSessions.get(sessionId);
    if (!s || Date.parse(s.expiresAt) <= Date.now() || s.allowedWorkspaces.includes(workspaceId)) return;
    s.allowedWorkspaces = [...s.allowedWorkspaces, workspaceId];
  }
  async deleteUserSessionsByEmail(email: string): Promise<string[]> {
    const norm = email.trim().toLowerCase();
    const deleted: string[] = [];
    for (const [id, s] of this.userSessions.entries()) {
      if (s.email.trim().toLowerCase() === norm) { this.userSessions.delete(id); deleted.push(id); }
    }
    return deleted;
  }
  async listUserAccess(): Promise<UserAccessRecord[]> {
    return [...this.userAccess.values()].sort((a, b) => a.email.localeCompare(b.email)).map((u) => ({
      ...u,
      allowedWorkspaces: [...u.allowedWorkspaces],
      finalizeWorkspaces: normalizeFinalizeSubset(u.finalizeWorkspaces, u.allowedWorkspaces),
    }));
  }
  async countUserAccess(): Promise<number> { return this.userAccess.size; }
  async getUserAccess(email: string): Promise<UserAccessRecord | null> {
    const u = this.userAccess.get(email.trim().toLowerCase());
    return u ? { ...u, allowedWorkspaces: [...u.allowedWorkspaces], finalizeWorkspaces: normalizeFinalizeSubset(u.finalizeWorkspaces, u.allowedWorkspaces) } : null;
  }
  async upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]> {
    const email = record.email.trim().toLowerCase();
    const existing = this.userAccess.get(email);
    const prevWs = existing ? existing.allowedWorkspaces : (opts?.envFallbackWorkspaces ?? []);
    const prevAdmin = existing ? existing.isAdmin : Boolean(opts?.envFallbackIsAdmin);
    const prevFinalize = existing
      ? normalizeFinalizeSubset(existing.finalizeWorkspaces, prevWs)
      : normalizeFinalizeSubset(opts?.envFallbackFinalizeWorkspaces, prevWs);
    if (opts?.actorAllowedWorkspaces && prevWs.some((w) => !opts.actorAllowedWorkspaces!.includes(w))) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
    const nextFinalize = normalizeFinalizeSubset(record.finalizeWorkspaces, record.allowedWorkspaces);
    const narrowed = Boolean(
      opts?.revokeSessions ||
      prevWs.some((w) => !record.allowedWorkspaces.includes(w)) ||
      prevFinalize.some((w) => !nextFinalize.includes(w)) ||
      (prevAdmin && !record.isAdmin),
    );
    this.userAccess.set(email, { ...record, email, allowedWorkspaces: [...record.allowedWorkspaces], finalizeWorkspaces: nextFinalize, createdAt: existing?.createdAt ?? record.createdAt });
    return narrowed ? this.deleteUserSessionsByEmail(email) : [];
  }
  async deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }> {
    const norm = email.trim().toLowerCase();
    const existing = this.userAccess.get(norm);
    if (existing && opts?.actorAllowedWorkspaces && existing.allowedWorkspaces.some((w) => !opts.actorAllowedWorkspaces!.includes(w))) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
    const deleted = this.userAccess.delete(norm);
    return { deleted, revokedSessionIds: deleted && opts?.revokeSessions ? await this.deleteUserSessionsByEmail(norm) : [] };
  }
  async getBootstrapState(): Promise<HubBootstrapStateRecord | null> { return this.bootstrapState ? { ...this.bootstrapState } : null; }
  async completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null> {
    if (this.bootstrapState || this.userAccess.size > 0) return null;
    const now = new Date().toISOString(), email = input.ownerEmail.trim().toLowerCase(), name = input.ownerName.trim();
    this.bootstrapState = { ownerEmail: email, ownerName: name, bootstrappedAt: now };
    this.userAccess.set(email, { email, displayName: name, allowedWorkspaces: ['personal'], finalizeWorkspaces: [], isAdmin: true, createdAt: now, updatedAt: now });
    return { ...this.bootstrapState };
  }
  async saveMagicLinkToken(record: MagicLinkTokenRecord): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.magicLinkTokens.entries()) if (Date.parse(v.expiresAt) <= now) this.magicLinkTokens.delete(k);
    this.magicLinkTokens.set(record.tokenHash, { ...record, inviteCodeHash: record.inviteCodeHash ?? null });
  }
  async consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null> {
    const e = this.magicLinkTokens.get(tokenHash);
    if (!e) return null;
    this.magicLinkTokens.delete(tokenHash);
    return Date.parse(e.expiresAt) <= Date.now() ? null : { ...e };
  }
  async createBetaInvite(record: BetaInviteRecord): Promise<void> { this.betaInvites.set(record.id, { ...record }); }
  async listBetaInvites(): Promise<BetaInviteRecord[]> {
    return [...this.betaInvites.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((i) => ({ ...i }));
  }
  async revokeBetaInvite(id: string): Promise<boolean> {
    const inv = this.betaInvites.get(id);
    if (!inv || inv.revokedAt) return false;
    inv.revokedAt = new Date().toISOString();
    return true;
  }
  async findActiveBetaInviteByCodeHash(codeHash: string): Promise<BetaInviteRecord | null> {
    const now = Date.now();
    for (const inv of this.betaInvites.values()) {
      if (inv.codeHash !== codeHash) continue;
      if (inv.revokedAt || inv.usedCount >= inv.maxUses) return null;
      if (inv.expiresAt && (!Number.isFinite(Date.parse(inv.expiresAt)) || Date.parse(inv.expiresAt) <= now)) return null;
      return { ...inv };
    }
    return null;
  }
  async provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null> {
    const email = input.email.trim().toLowerCase();
    if (!email) return null;
    const existing = this.userAccess.get(email);
    if (existing) {
      return existing.allowedWorkspaces.length > 0
        ? { ...existing, allowedWorkspaces: [...existing.allowedWorkspaces], finalizeWorkspaces: normalizeFinalizeSubset(existing.finalizeWorkspaces, existing.allowedWorkspaces) }
        : null;
    }
    // Fail closed if this email was previously provisioned and subsequently revoked.
    if (this.userQuotas.has(email)) return null;
    let inviteId: string | null = null;
    let quotaCfg = input.defaultQuota;
    const nowMs = Date.now();
    const activeInv = input.inviteCodeHash
      ? [...this.betaInvites.values()].find((i) => i.codeHash === input.inviteCodeHash && !i.revokedAt && i.usedCount < i.maxUses && (!i.expiresAt || Date.parse(i.expiresAt) > nowMs))
      : undefined;
    if (activeInv) {
      activeInv.usedCount += 1;
      inviteId = activeInv.id;
      quotaCfg = { maxCouncils: activeInv.maxCouncils, creditCapUsd: activeInv.creditCapUsd, perCouncilCapUsd: activeInv.perCouncilCapUsd };
    } else if (!input.allowOpenBeta) {
      return null;
    }
    let wsId: WorkspaceId = `u_${randomBytes(6).toString('hex')}`;
    for (let i = 0; i < 5 && this.hasWorkspaceInUse(wsId); i += 1) wsId = `u_${randomBytes(6).toString('hex')}`;
    if (this.hasWorkspaceInUse(wsId)) return null;
    const now = new Date().toISOString();
    this.workspaces.set(wsId, 'Personal');
    const access: UserAccessRecord = {
      email, displayName: input.displayName.trim().slice(0, 120),
      allowedWorkspaces: [wsId], finalizeWorkspaces: [wsId], isAdmin: false, createdAt: now, updatedAt: now,
    };
    this.userAccess.set(email, access);
    this.userQuotas.set(email, {
      email, workspaceId: wsId, inviteId, maxCouncils: quotaCfg.maxCouncils, creditCapUsd: quotaCfg.creditCapUsd,
      perCouncilCapUsd: quotaCfg.perCouncilCapUsd, councilsUsed: 0, spendUsd: 0, createdAt: now, updatedAt: now,
    });
    return { ...access, allowedWorkspaces: [...access.allowedWorkspaces], finalizeWorkspaces: [...(access.finalizeWorkspaces ?? [])] };
  }

  async saveSubscription(sub: Sep3415Subscription): Promise<void> {
    this.subscriptions.set(sub.id, { ...sub });
  }

  async listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]> {
    return Array.from(this.subscriptions.values()).filter(
      (s) =>
        s.active &&
        (workspaceId === undefined || s.workspaceId === workspaceId) &&
        (councilId === undefined || s.councilId === null || s.councilId === councilId),
    );
  }

  async deleteSubscription(
    id: string,
    scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean },
  ): Promise<boolean> {
    const sub = this.subscriptions.get(id);
    if (!sub) return false;
    if (scope && !scope.isGlobalAdmin) {
      if (sub.workspaceId !== scope.workspaceId) return false;
      if (scope.councilId !== null && sub.councilId !== scope.councilId) return false;
      if (!scope.isOwner && sub.seatId !== scope.seatId) return false;
    }
    return this.subscriptions.delete(id);
  }

  async getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null> {
    const found = this.attachmentFiles.get(`${councilId}:${attachmentId}`);
    return found ? { ...found, dataBytes: Buffer.from(found.dataBytes) } : null;
  }

  async listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]> {
    return Array.from(this.attachmentFiles.values())
      .filter((f) => f.councilId === councilId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((f) => ({ ...f, dataBytes: Buffer.from(f.dataBytes) }));
  }

  async saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean> {
    const now = Date.now();
    for (const [k, v] of this.runnerPairingCodes.entries()) if (Date.parse(v.expiresAt) <= now) this.runnerPairingCodes.delete(k);
    if (this.runnerPairingCodes.has(record.codeHash)) return false;
    this.runnerPairingCodes.set(record.codeHash, { ...record });
    return true;
  }
  async consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null> {
    const entry = this.runnerPairingCodes.get(codeHash);
    if (!entry) return null;
    this.runnerPairingCodes.delete(codeHash);
    return Date.parse(entry.expiresAt) <= Date.now() ? null : { ...entry };
  }
  async saveRunnerToken(record: RunnerTokenRecord): Promise<void> { this.runnerTokens.set(record.tokenHash, { ...record }); }
  async findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null> {
    const t = this.runnerTokens.get(tokenHash);
    return t && !t.revokedAt ? { ...t } : null;
  }
  async listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]> {
    return Array.from(this.runnerTokens.values())
      .filter((t) => !t.revokedAt && (!workspaceId || t.workspaceId === workspaceId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => ({ ...t }));
  }
  async touchRunnerTokenLastSeen(id: string): Promise<void> {
    for (const t of this.runnerTokens.values()) if (t.id === id && !t.revokedAt) t.lastSeenAt = new Date().toISOString();
  }
  async revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean> {
    for (const t of this.runnerTokens.values()) {
      if (t.id === id && !t.revokedAt && (!workspaceId || t.workspaceId === workspaceId)) { t.revokedAt = new Date().toISOString(); return true; }
    }
    return false;
  }
  async getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null> {
    const rec = this.workspaceSettings.get(workspaceId);
    return rec ? { ...rec } : null;
  }

  async upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void> {
    const prev = this.workspaceSettings.get(record.workspaceId);
    this.workspaceSettings.set(record.workspaceId, {
      ...record,
      shareGlobalLeaderboard: record.shareGlobalLeaderboard !== undefined ? Boolean(record.shareGlobalLeaderboard) : Boolean(prev?.shareGlobalLeaderboard),
    });
  }
  async setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void> {
    const prev = this.workspaceSettings.get(workspaceId);
    this.workspaceSettings.set(workspaceId, {
      workspaceId,
      anthropicModel: prev?.anthropicModel ?? null,
      openaiModel: prev?.openaiModel ?? null,
      geminiModel: prev?.geminiModel ?? null,
      shareGlobalLeaderboard: enabled,
      updatedBy,
      updatedAt,
    });
  }
  async listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]> {
    const out: WorkspaceId[] = [];
    for (const [ws, rec] of this.workspaceSettings.entries()) {
      if (rec.shareGlobalLeaderboard) out.push(ws);
    }
    return out;
  }
  private isShareLinkActive(rec: ShareLinkRecord, nowMs = Date.now()): boolean {
    const exp = Date.parse(rec.expiresAt);
    return !rec.revokedAt && Number.isFinite(exp) && exp > nowMs;
  }
  async saveShareLink(record: ShareLinkRecord): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.shareLinks.entries()) if (Date.parse(v.expiresAt) <= now) this.shareLinks.delete(k);
    this.shareLinks.set(record.tokenHash, { ...record });
  }
  async findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null> {
    const rec = this.shareLinks.get(tokenHash);
    return rec && this.isShareLinkActive(rec) ? { ...rec } : null;
  }
  async listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]> {
    const now = Date.now();
    return Array.from(this.shareLinks.values())
      .filter((l) => l.councilId === councilId && l.workspaceId === workspaceId && this.isShareLinkActive(l, now))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((l) => ({ ...l }));
  }
  async revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean> {
    for (const l of this.shareLinks.values()) {
      if (l.id === id && l.councilId === councilId && l.workspaceId === workspaceId && !l.revokedAt) { l.revokedAt = new Date().toISOString(); return true; }
    }
    return false;
  }
  async getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null> { const r = this.workspaceGoogleDocsAuth.get(workspaceId); return r ? { ...r } : null; }
  async upsertWorkspaceGoogleDocsAuth(record: WorkspaceGoogleDocsAuthRecord): Promise<void> { this.workspaceGoogleDocsAuth.set(record.workspaceId, { ...record }); }
  async deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean> { return this.workspaceGoogleDocsAuth.delete(workspaceId); }
  async getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null> { return this.workspaceDriveFolders.get(workspaceId) ?? null; }
  async getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null> { return this.workspaceGoogleAccounts.get(workspaceId) ?? null; }
  setWorkspaceGoogleAccount(workspaceId: WorkspaceId, email: string | null): void { this.workspaceGoogleAccounts.set(workspaceId, email); }
  async createEmailIntakeJobIfAbsent(job: EmailIntakeJobRecord): Promise<boolean> {
    if (this.emailIntakeJobs.has(job.id) || Array.from(this.emailIntakeJobs.values()).some((j) => j.providerMessageId === job.providerMessageId)) return false;
    this.emailIntakeJobs.set(job.id, { ...job }); return true;
  }
  async attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void> { const j = this.emailIntakeJobs.get(jobId); if (j) j.councilId = councilId; }
  async deleteUnattachedEmailIntakeJob(jobId: string): Promise<void> { const j = this.emailIntakeJobs.get(jobId); if (j && !j.councilId) this.emailIntakeJobs.delete(jobId); }
  async claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null> {
    const j = Array.from(this.emailIntakeJobs.values()).find((x) => x.councilId === councilId && x.status === 'queued');
    if (!j) return null; j.status = 'sending'; return { ...j };
  }
  async markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error: string | null = null): Promise<void> {
    const j = this.emailIntakeJobs.get(jobId);
    if (j) { j.status = status; j.error = error; if (status === 'sent') j.sentAt = new Date().toISOString(); }
  }
  async savePushSubscription(r: PushSubscriptionRecord): Promise<boolean> {
    const email = r.userEmail.trim().toLowerCase(), prev = this.pushSubscriptions.get(r.endpoint);
    if (prev && prev.userEmail !== email) return false;
    this.pushSubscriptions.set(r.endpoint, { ...r, userEmail: email }); return true;
  }
  async deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean> {
    const existing = this.pushSubscriptions.get(endpoint);
    if (!existing || (userEmail && existing.userEmail !== userEmail.trim().toLowerCase())) return false;
    return this.pushSubscriptions.delete(endpoint);
  }
  async listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]> {
    return Array.from(this.pushSubscriptions.values()).filter((s) => s.workspaceId === workspaceId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((s) => ({ ...s }));
  }
  async getUserQuota(email: string): Promise<UserQuotaRecord | null> {
    const q = this.userQuotas.get(email.trim().toLowerCase());
    return q ? { ...q } : null;
  }
  async getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null> {
    for (const q of this.userQuotas.values()) if (q.workspaceId === workspaceId) return { ...q };
    return null;
  }
  async upsertUserQuota(record: UserQuotaRecord): Promise<void> {
    const norm = record.email.trim().toLowerCase();
    this.userQuotas.set(norm, { ...record, email: norm });
  }
  async reserveUserCouncilQuota(input: {
    email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number;
  }): Promise<QuotaReserveOutcome> {
    const norm = input.email.trim().toLowerCase();
    const q = this.userQuotas.get(norm);
    if (!q) return { ok: true, quota: null, reserved: false };
    if (q.councilsUsed >= q.maxCouncils) return { ok: false, code: 'quota_councils_exhausted', quota: { ...q } };
    if (input.isPaidCloud && q.spendUsd >= q.creditCapUsd) return { ok: false, code: 'quota_credit_exhausted', quota: { ...q } };
    const runningStatuses = new Set(['briefed', 'round1_blind', 'synthesizing', 'critiquing', 'revising']);
    const activeCount = [...this.councils.values()].filter(
      (c) => c.workspaceId === input.workspaceId && !c.paused && runningStatuses.has(c.status),
    ).length;
    if (activeCount >= input.maxActiveCouncils) return { ok: false, code: 'rate_limited_concurrent', quota: { ...q } };
    const sinceMs = Date.now() - 60 * 60 * 1000;
    const recentStarts = this.councilCreations.filter((e) => (e.actorSeatId === norm || e.actorSeatId === `email:${norm}`) && e.atMs >= sinceMs).length;
    if (recentStarts >= input.maxPerHour) return { ok: false, code: 'rate_limited_hourly', quota: { ...q } };
    q.councilsUsed += 1;
    q.updatedAt = new Date().toISOString();
    return { ok: true, quota: { ...q }, reserved: true };
  }
  async refundUserCouncilQuota(email: string): Promise<void> {
    const q = this.userQuotas.get(email.trim().toLowerCase());
    if (q && q.councilsUsed > 0) { q.councilsUsed -= 1; q.updatedAt = new Date().toISOString(); }
  }
  async claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'credit_cap'; limitUsd: number }> {
    const now = Date.now(), cutoff = now - 24 * 60 * 60 * 1000;
    if (this.hostedSpendEvents.has(input.reservationId)) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
    let globalTotal = 0, wsReserved = 0;
    for (const e of this.hostedSpendEvents.values()) {
      if (e.atMs < cutoff) continue;
      globalTotal += e.costUsd;
      if (e.status === 'reserved' && e.workspaceId === input.workspaceId) wsReserved += e.costUsd;
    }
    const safeReserve = Number.isFinite(input.reserveUsd) && input.reserveUsd > 0 ? input.reserveUsd : 0;
    if (globalTotal + safeReserve > input.dailyCapUsd) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
    const q = [...this.userQuotas.values()].find((item) => item.workspaceId === input.workspaceId);
    if (q && q.spendUsd + wsReserved + safeReserve > q.creditCapUsd) return { ok: false, code: 'credit_cap', limitUsd: q.creditCapUsd };
    this.hostedSpendEvents.set(input.reservationId, { id: input.reservationId, workspaceId: input.workspaceId, councilId: input.councilId, costUsd: safeReserve, status: 'reserved', atMs: now });
    return { ok: true };
  }
  async settleHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number;
  }): Promise<void> {
    const cost = Number.isFinite(input.actualCostUsd) && input.actualCostUsd > 0 ? input.actualCostUsd : 0;
    const prev = this.hostedSpendEvents.get(input.reservationId);
    if (cost <= 0) {
      if (prev?.status === 'reserved') this.hostedSpendEvents.delete(input.reservationId);
      return;
    }
    if (prev?.status === 'settled') return;
    this.hostedSpendEvents.set(input.reservationId, { id: input.reservationId, workspaceId: input.workspaceId, councilId: input.councilId, costUsd: cost, status: 'settled', atMs: Date.now() });
    for (const q of this.userQuotas.values()) {
      if (q.workspaceId === input.workspaceId) { q.spendUsd += cost; q.updatedAt = new Date().toISOString(); }
    }
  }
  async recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void> {
    await this.settleHostedSpendReservation({ reservationId: `sp_${randomUUID().slice(0, 12)}`, ...input, actualCostUsd: input.costUsd });
  }
  async getGlobalHostedSpendLast24h(): Promise<number> {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    let total = 0;
    for (const e of this.hostedSpendEvents.values()) if (e.atMs >= cutoff) total += e.costUsd;
    return total;
  }
}

export class PostgresCouncilStore implements CouncilStore {
  private pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async init(): Promise<void> {
    const dir = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(join(dir, '../db/schema.sql'), 'utf-8');
    await this.pool.query(sql);
  }

  async getSchemaVersion(): Promise<string> {
    const res = await this.pool.query(
      'SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1',
    );
    return res.rowCount && res.rows[0]?.version ? String(res.rows[0].version) : 'unknown';
  }

  private async upsertSeatRuns(client: { query: Pool['query'] }, council: Council): Promise<void> {
    for (const m of Object.values(council.seatMetrics)) {
      await client.query(
        `INSERT INTO seat_runs (
          id, council_id, workspace_id, category, seat_id, vendor, model_id, wake_mode,
          latency_ms, cost_usd, cost_acus, timed_out, citations_checked, citations_passed,
          p0_raised, p0_accepted, p1_raised, p1_accepted, solo_catches, blind_winner, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW())
        ON CONFLICT (id) DO UPDATE SET
          vendor = EXCLUDED.vendor, model_id = EXCLUDED.model_id,
          latency_ms = EXCLUDED.latency_ms, cost_usd = EXCLUDED.cost_usd, cost_acus = EXCLUDED.cost_acus,
          timed_out = EXCLUDED.timed_out, citations_checked = EXCLUDED.citations_checked,
          citations_passed = EXCLUDED.citations_passed, p0_raised = EXCLUDED.p0_raised,
          p0_accepted = EXCLUDED.p0_accepted, p1_raised = EXCLUDED.p1_raised, p1_accepted = EXCLUDED.p1_accepted,
          solo_catches = EXCLUDED.solo_catches, blind_winner = EXCLUDED.blind_winner, updated_at = NOW()`,
        [
          `${council.id}:${m.seatId}`, council.id, council.workspaceId, m.category, m.seatId, m.vendor, m.modelId, m.wakeMode,
          m.latencyMs, m.costUsd, m.costAcus, m.timedOut, m.citationsChecked, m.citationsPassed,
          m.p0Raised, m.p0Accepted, m.p1Raised, m.p1Accepted, m.soloCatches, m.blindWinner,
        ],
      );
    }
  }

  async createCouncilIfAbsent(
    council: Council,
    eventType = 'council.created',
    actorSeatId = 'owner',
    attachmentFiles: StoredAttachmentFile[] = [],
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [council.workspaceId, formatWorkspaceLabel(council.workspaceId)],
      );
      const ins = await client.query(
        `INSERT INTO councils (id, workspace_id, project_id, title, category, data_class, mode, status, archived, brief_revision, chair_seat_id, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          council.id, council.workspaceId, council.projectId ?? null, council.title, council.category, council.dataClass, council.mode,
          council.status, Boolean(council.archived), council.briefRevision, council.chairSeatId, JSON.stringify(council), council.createdAt, council.updatedAt,
        ],
      );
      if (ins.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      for (const file of attachmentFiles) {
        await client.query(
          `INSERT INTO council_files (id, council_id, workspace_id, filename, mime_type, size_bytes, sha256, data_bytes, extracted_text, exif_stripped, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [file.id, file.councilId, file.workspaceId, file.filename, file.mimeType, file.sizeBytes, file.sha256, file.dataBytes, file.extractedText ?? null, file.exifStripped, file.createdAt],
        );
      }
      await client.query(
        'INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json) VALUES ($1,$2,$3,$4)',
        [council.id, eventType, actorSeatId, JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision })],
      );
      await this.upsertSeatRuns(client, council);
      await this.upsertSeatEvaluations(client, council);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async upsertSeatEvaluations(client: { query: Pool['query'] }, council: Council): Promise<void> {
    const evals = Array.isArray(council.evaluations) ? council.evaluations : [];
    const keepIds = evals.map((e) => e.id);
    if (keepIds.length === 0) {
      await client.query('DELETE FROM seat_evaluations WHERE council_id = $1', [council.id]);
      return;
    }
    await client.query('DELETE FROM seat_evaluations WHERE council_id = $1 AND NOT (id = ANY($2::text[]))', [
      council.id,
      keepIds,
    ]);
    for (const ev of evals) {
      await client.query(
        `INSERT INTO seat_evaluations (
          id, council_id, seat_id, vendor, model_id, category, evaluator_type,
          judge_model_id, blind_winner, scores_json, notes, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET
          judge_model_id = EXCLUDED.judge_model_id,
          blind_winner = EXCLUDED.blind_winner,
          scores_json = EXCLUDED.scores_json,
          notes = EXCLUDED.notes
        WHERE seat_evaluations.council_id = EXCLUDED.council_id`,
        [
          ev.id,
          council.id,
          ev.seatId,
          ev.vendor,
          ev.modelId,
          ev.category,
          ev.evaluatorType,
          ev.judgeModelId ?? null,
          ev.blindWinner,
          ev.scores ? JSON.stringify(ev.scores) : null,
          ev.notes ?? null,
          ev.createdAt,
        ],
      );
    }
  }

  async saveCouncil(council: Council, eventType = 'council.updated', actorSeatId = 'system'): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO councils (id, workspace_id, project_id, title, category, data_class, mode, status, archived, brief_revision, chair_seat_id, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
           project_id = EXCLUDED.project_id,
           title = EXCLUDED.title,
           status = EXCLUDED.status,
           archived = EXCLUDED.archived,
           brief_revision = EXCLUDED.brief_revision,
           chair_seat_id = EXCLUDED.chair_seat_id,
           state_json = EXCLUDED.state_json,
           updated_at = EXCLUDED.updated_at`,
        [
          council.id,
          council.workspaceId,
          council.projectId ?? null,
          council.title,
          council.category,
          council.dataClass,
          council.mode,
          council.status,
          Boolean(council.archived),
          council.briefRevision,
          council.chairSeatId,
          JSON.stringify(council),
          council.createdAt,
          council.updatedAt,
        ],
      );

      await client.query(
        `INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json)
         VALUES ($1, $2, $3, $4)`,
        [
          council.id,
          eventType,
          actorSeatId,
          JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision }),
        ],
      );

      await this.upsertSeatRuns(client, council);
      await this.upsertSeatEvaluations(client, council);

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async saveCouncilIfUnchanged(
    council: Council,
    expectedUpdatedAt: string,
    expectedNextCursor: number,
    eventType = 'council.updated',
    actorSeatId = 'system',
    consumeTokenId?: string,
    fileOps?: CouncilFileOps,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (consumeTokenId) {
        const tok = await client.query(
          'UPDATE seat_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) RETURNING id',
          [consumeTokenId],
        );
        if ((tok.rowCount ?? 0) === 0) {
          await client.query('ROLLBACK');
          throw new ProtocolError('TOKEN_ALREADY_USED', 'Ephemeral turn token has already been consumed or expired.');
        }
      }
      const upd = await client.query(
        `UPDATE councils
         SET project_id = $2, title = $3, status = $4, archived = $5, brief_revision = $6, chair_seat_id = $7, state_json = $8, updated_at = $9
         WHERE id = $1 AND state_json->>'updatedAt' = $10 AND (state_json->>'nextCursor')::int = $11`,
        [
          council.id,
          council.projectId ?? null,
          council.title,
          council.status,
          Boolean(council.archived),
          council.briefRevision,
          council.chairSeatId,
          JSON.stringify(council),
          council.updatedAt,
          expectedUpdatedAt,
          expectedNextCursor,
        ],
      );
      if ((upd.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        'INSERT INTO event_log (council_id, event_type, actor_seat_id, payload_json) VALUES ($1, $2, $3, $4)',
        [
          council.id,
          eventType,
          actorSeatId,
          JSON.stringify({ status: council.status, round: council.round, briefRevision: council.briefRevision }),
        ],
      );
      await this.upsertSeatRuns(client, council);
      await this.upsertSeatEvaluations(client, council);
      if (fileOps?.deletedIds?.length) {
        await client.query('DELETE FROM council_files WHERE council_id = $1 AND id = ANY($2::text[])', [
          council.id,
          fileOps.deletedIds,
        ]);
      }
      for (const file of fileOps?.added ?? []) {
        if (file.councilId !== council.id || file.workspaceId !== council.workspaceId) {
          throw new ProtocolError('INVALID_ATTACHMENT', `Attachment '${file.id}' does not match council ${council.id}/${council.workspaceId}.`);
        }
        await client.query(
          `INSERT INTO council_files (id, council_id, workspace_id, filename, mime_type, size_bytes, sha256, data_bytes, extracted_text, exif_stripped, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            file.id, file.councilId, file.workspaceId, file.filename, file.mimeType, file.sizeBytes,
            file.sha256, file.dataBytes, file.extractedText ?? null, file.exifStripped, file.createdAt,
          ],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getCouncil(id: string): Promise<Council | null> {
    const res = await this.pool.query('SELECT project_id, archived, state_json FROM councils WHERE id = $1', [id]);
    if (res.rowCount === 0) return null;
    const council = hydrateCouncil(res.rows[0].state_json as Council);
    council.projectId = (res.rows[0].project_id as string | null) ?? null;
    council.archived = Boolean(res.rows[0].archived);
    council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
    return council;
  }

  async listCouncils(workspaceId?: WorkspaceId): Promise<Council[]> {
    const res = workspaceId
      ? await this.pool.query('SELECT project_id, archived, state_json FROM councils WHERE workspace_id = $1 ORDER BY updated_at DESC', [
          workspaceId,
        ])
      : await this.pool.query('SELECT project_id, archived, state_json FROM councils ORDER BY updated_at DESC');
    return res.rows.map((r) => {
      const council = hydrateCouncil(r.state_json as Council);
      council.projectId = (r.project_id as string | null) ?? null;
      council.archived = Boolean(r.archived);
      council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
      return council;
    });
  }

  async countCouncilsCreatedBySince(actorSeatId: string, sinceIso: string): Promise<number> {
    const res = await this.pool.query(
      "SELECT COUNT(*)::int AS n FROM event_log WHERE event_type = 'council.created' AND actor_seat_id = $1 AND created_at >= $2",
      [actorSeatId, sinceIso],
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  async listActiveCouncils(): Promise<Council[]> {
    const res = await this.pool.query(
      `SELECT project_id, archived, state_json FROM councils
       WHERE status NOT IN ('accepted', 'killed')
         AND COALESCE((state_json->>'paused')::boolean, false) = false
         AND (
           status IN ('round1_blind', 'synthesizing', 'critiquing', 'revising')
           OR EXISTS (
             SELECT 1
             FROM jsonb_array_elements(COALESCE(state_json->'assignments', '[]'::jsonb)) AS a
             WHERE a->>'status' = 'active'
           )
         )`,
    );
    return res.rows.map((r) => {
      const council = hydrateCouncil(r.state_json as Council);
      council.projectId = (r.project_id as string | null) ?? null;
      council.archived = Boolean(r.archived);
      council.archivedAt = council.archived ? (council.archivedAt ?? council.updatedAt) : null;
      return council;
    });
  }

  private mapProjectRow(r: Record<string, unknown>): Project {
    return {
      id: String(r.id),
      workspaceId: r.workspace_id as WorkspaceId,
      name: String(r.name),
      description: String(r.description ?? ''),
      color: (r.color as ProjectColor) ?? 'stone',
      icon: String(r.icon ?? 'folder'),
      defaultContext: String(r.default_context ?? ''),
      defaultConstraints: Array.isArray(r.default_constraints) ? r.default_constraints.map(String) : [],
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }

  async createProject(project: Project): Promise<void> {
    await this.ensureWorkspaces([project.workspaceId]);
    await this.pool.query(
      `INSERT INTO projects (id, workspace_id, name, description, color, icon, default_context, default_constraints, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [project.id, project.workspaceId, project.name, project.description, project.color, project.icon, project.defaultContext, project.defaultConstraints, project.createdAt, project.updatedAt],
    );
  }

  async updateProject(project: Project, expectedUpdatedAt?: string): Promise<boolean> {
    const params = [project.id, project.name, project.description, project.color, project.icon, project.defaultContext, project.defaultConstraints, project.updatedAt];
    const where = expectedUpdatedAt ? 'WHERE id = $1 AND updated_at = $9' : 'WHERE id = $1';
    if (expectedUpdatedAt) params.push(expectedUpdatedAt);
    const res = await this.pool.query(
      `UPDATE projects SET name=$2, description=$3, color=$4, icon=$5, default_context=$6, default_constraints=$7, updated_at=$8 ${where}`,
      params,
    );
    return (res.rowCount ?? 0) > 0;
  }

  async deleteProject(id: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Delete project FIRST so Postgres FOR KEY SHARE locks serialize against concurrent inserts/updates referencing this project.
      const res = await client.query('DELETE FROM projects WHERE id = $1', [id]);
      if ((res.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `UPDATE councils
         SET project_id = NULL,
             updated_at = NOW(),
             state_json = jsonb_set(
               jsonb_set(
                 jsonb_set(state_json, '{projectId}', 'null'::jsonb, true),
                 '{updatedAt}', to_jsonb(to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), true
               ),
               '{nextCursor}', to_jsonb(COALESCE((state_json->>'nextCursor')::int, 1) + 1), true
             )
         WHERE project_id = $1 OR state_json->>'projectId' = $1`,
        [id],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getProject(id: string): Promise<Project | null> {
    const res = await this.pool.query('SELECT * FROM projects WHERE id = $1', [id]);
    if (res.rowCount === 0) return null;
    return this.mapProjectRow(res.rows[0] as Record<string, unknown>);
  }

  async listProjects(workspaceId?: WorkspaceId): Promise<Project[]> {
    const res = workspaceId
      ? await this.pool.query('SELECT * FROM projects WHERE workspace_id = $1 ORDER BY updated_at DESC', [workspaceId])
      : await this.pool.query('SELECT * FROM projects ORDER BY updated_at DESC');
    return res.rows.map((r) => this.mapProjectRow(r as Record<string, unknown>));
  }

  async saveToken(record: SeatTokenRecord): Promise<void> {
    await this.ensureWorkspaces([record.workspaceId]);
    const sql = `INSERT INTO seat_tokens (id, token_hash, workspace_id, council_id, seat_id, vendor, model_id, scopes, assignment_id, expires_at, revoked_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`;
    const params = [
      record.id,
      record.tokenHash,
      record.workspaceId,
      record.councilId,
      record.seatId,
      record.vendor,
      record.modelId,
      record.scopes,
      record.assignmentId ?? null,
      record.expiresAt ?? null,
      record.revokedAt,
      record.createdAt,
    ];
    if (!record.assignmentId) { await this.pool.query(sql, params); return; }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [record.assignmentId]);
      await client.query('UPDATE seat_tokens SET revoked_at = NOW() WHERE assignment_id = $1 AND revoked_at IS NULL', [record.assignmentId]);
      await client.query(sql, params);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }

  async findTokenByHash(tokenHash: string): Promise<SeatTokenRecord | null> {
    const res = await this.pool.query(
      'SELECT * FROM seat_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())',
      [tokenHash],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      tokenHash: r.token_hash,
      workspaceId: r.workspace_id,
      councilId: r.council_id,
      seatId: r.seat_id,
      vendor: r.vendor,
      modelId: r.model_id,
      scopes: r.scopes,
      assignmentId: r.assignment_id ?? null,
      expiresAt: r.expires_at ? (r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at)) : null,
      revokedAt: r.revoked_at,
      createdAt: r.created_at,
    };
  }

  async findTokenById(id: string): Promise<SeatTokenRecord | null> {
    const res = await this.pool.query(
      'SELECT * FROM seat_tokens WHERE id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())',
      [id],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      tokenHash: r.token_hash,
      workspaceId: r.workspace_id,
      councilId: r.council_id,
      seatId: r.seat_id,
      vendor: r.vendor,
      modelId: r.model_id,
      scopes: r.scopes,
      assignmentId: r.assignment_id ?? null,
      expiresAt: r.expires_at ? (r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at)) : null,
      revokedAt: r.revoked_at,
      createdAt: r.created_at,
    };
  }

  async getChairTokenReadiness(workspaceId: WorkspaceId, seatId: string, opts?: ChairTokenProbeOptions): Promise<ChairTokenReadiness> {
    const res = await this.pool.query(
      `SELECT council_id, scopes, vendor FROM seat_tokens
       WHERE workspace_id = $1 AND seat_id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`,
      [workspaceId, seatId],
    );
    return classifyChairTokens(
      res.rows.map((r) => ({
        councilId: (r.council_id as string | null) ?? null,
        scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
        vendor: String(r.vendor ?? 'custom'),
      })),
      opts,
    );
  }

  async revokeToken(id: string): Promise<void> {
    await this.pool.query('UPDATE seat_tokens SET revoked_at = NOW() WHERE id = $1', [id]);
  }

  async revokeTokensByAssignment(assignmentId: string): Promise<void> {
    await this.pool.query('UPDATE seat_tokens SET revoked_at = NOW() WHERE assignment_id = $1 AND revoked_at IS NULL', [assignmentId]);
  }

  async saveOAuthClient(client: OAuthClientRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       VALUES ($1, $2, $3)
       ON CONFLICT (client_id) DO UPDATE SET
         client_name = EXCLUDED.client_name,
         redirect_uris = EXCLUDED.redirect_uris`,
      [client.clientId, client.clientName, client.redirectUris],
    );
  }

  async findOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    const res = await this.pool.query('SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = $1', [
      clientId,
    ]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      clientId: r.client_id,
      clientName: r.client_name,
      redirectUris: r.redirect_uris,
    };
  }

  async saveOAuthCode(code: OAuthCodeRecord): Promise<void> {
    await this.ensureWorkspaces([code.workspaceId]);
    await this.pool.query('DELETE FROM oauth_codes WHERE expires_at <= NOW()');
    await this.pool.query(
      `INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, subject_seat_id, vendor, workspace_id, scopes, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        code.code,
        code.clientId,
        code.redirectUri,
        code.codeChallenge,
        code.seatId,
        code.vendor,
        code.workspaceId,
        code.scopes,
        code.expiresAt,
      ],
    );
  }

  async consumeOAuthCode(
    code: string,
    expected?: { clientId: string; redirectUri: string; codeChallenge: string },
  ): Promise<OAuthCodeRecord | null> {
    const res = expected
      ? await this.pool.query(
          `DELETE FROM oauth_codes
           WHERE code = $1
             AND client_id = $2
             AND redirect_uri = $3
             AND code_challenge <> ''
             AND code_challenge = $4
             AND expires_at > NOW()
           RETURNING code, client_id, redirect_uri, code_challenge, subject_seat_id, vendor, workspace_id, scopes, expires_at`,
          [code, expected.clientId, expected.redirectUri, expected.codeChallenge],
        )
      : await this.pool.query(
          `DELETE FROM oauth_codes
           WHERE code = $1 AND expires_at > NOW()
           RETURNING code, client_id, redirect_uri, code_challenge, subject_seat_id, vendor, workspace_id, scopes, expires_at`,
          [code],
        );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      code: r.code,
      clientId: r.client_id,
      redirectUri: r.redirect_uri,
      codeChallenge: r.code_challenge,
      seatId: r.subject_seat_id,
      vendor: r.vendor ?? 'custom',
      workspaceId: r.workspace_id as WorkspaceId,
      scopes: r.scopes,
      expiresAt: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
    };
  }

  async saveUserSession(session: UserSessionRecord): Promise<void> {
    await this.pool.query('DELETE FROM user_sessions WHERE expires_at <= NOW()');
    await this.pool.query(
      `INSERT INTO user_sessions (id, email, name, picture, allowed_workspaces, is_admin, auth_method, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email,
         name = EXCLUDED.name,
         picture = EXCLUDED.picture,
         allowed_workspaces = EXCLUDED.allowed_workspaces,
         is_admin = EXCLUDED.is_admin,
         auth_method = EXCLUDED.auth_method,
         expires_at = EXCLUDED.expires_at,
         created_at = EXCLUDED.created_at`,
      [
        session.id,
        session.email,
        session.name,
        session.picture,
        session.allowedWorkspaces,
        session.isAdmin,
        session.authMethod ?? 'google',
        session.expiresAt,
        session.createdAt,
      ],
    );
  }

  async findUserSession(id: string): Promise<UserSessionRecord | null> {
    const res = await this.pool.query(
      `SELECT id, email, name, picture, allowed_workspaces, is_admin, auth_method, expires_at, created_at
       FROM user_sessions
       WHERE id = $1 AND expires_at > NOW()`,
      [id],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      picture: r.picture ?? null,
      allowedWorkspaces: r.allowed_workspaces as WorkspaceId[],
      isAdmin: Boolean(r.is_admin),
      authMethod: r.auth_method === 'magic_link' || r.auth_method === 'bootstrap' ? r.auth_method : 'google',
      expiresAt: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    };
  }

  async deleteUserSession(id: string): Promise<void> { await this.pool.query('DELETE FROM user_sessions WHERE id = $1', [id]); }
  async addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void> {
    await this.pool.query(
      `UPDATE user_sessions
       SET allowed_workspaces = array_append(allowed_workspaces, $2)
       WHERE id = $1 AND expires_at > NOW() AND NOT ($2 = ANY(allowed_workspaces))`,
      [sessionId, workspaceId],
    );
  }
  async deleteUserSessionsByEmail(email: string): Promise<string[]> {
    const res = await this.pool.query('DELETE FROM user_sessions WHERE LOWER(email) = $1 RETURNING id', [email.trim().toLowerCase()]);
    return res.rows.map((r) => String(r.id));
  }
  private mapUserAccessRow(r: Record<string, unknown>): UserAccessRecord {
    const allowedWorkspaces = Array.isArray(r.allowed_workspaces) ? (r.allowed_workspaces as WorkspaceId[]) : [];
    const isAdmin = Boolean(r.is_admin);
    const rawFinalize = Array.isArray(r.finalize_workspaces) ? (r.finalize_workspaces as WorkspaceId[]) : [];
    return {
      email: String(r.email), displayName: String(r.display_name ?? ''),
      allowedWorkspaces,
      finalizeWorkspaces: normalizeFinalizeSubset(rawFinalize, allowedWorkspaces),
      isAdmin,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }
  async listUserAccess(): Promise<UserAccessRecord[]> {
    const res = await this.pool.query('SELECT email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at FROM user_workspace_access ORDER BY email ASC');
    return res.rows.map((r) => this.mapUserAccessRow(r as Record<string, unknown>));
  }
  async countUserAccess(): Promise<number> { return Number((await this.pool.query('SELECT COUNT(*)::int AS cnt FROM user_workspace_access')).rows[0]?.cnt ?? 0); }
  async getUserAccess(email: string): Promise<UserAccessRecord | null> {
    const res = await this.pool.query('SELECT email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at FROM user_workspace_access WHERE email = $1', [email.trim().toLowerCase()]);
    return res.rowCount ? this.mapUserAccessRow(res.rows[0] as Record<string, unknown>) : null;
  }
  private async runAccessTx<T>(fn: (client: { query: Pool['query'] }) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally { client.release(); }
  }
  async upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]> {
    const norm = record.email.trim().toLowerCase();
    return this.runAccessTx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [norm]);
      const cur = await c.query('SELECT allowed_workspaces, finalize_workspaces, is_admin FROM user_workspace_access WHERE email = $1 FOR UPDATE', [norm]);
      const prevWs: WorkspaceId[] = cur.rowCount ? ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []) : (opts?.envFallbackWorkspaces ?? []);
      const prevAdmin = cur.rowCount ? Boolean(cur.rows[0].is_admin) : Boolean(opts?.envFallbackIsAdmin);
      const prevFinalize = cur.rowCount
        ? normalizeFinalizeSubset((cur.rows[0].finalize_workspaces as WorkspaceId[]) ?? [], prevWs)
        : normalizeFinalizeSubset(opts?.envFallbackFinalizeWorkspaces, prevWs);
      if (opts?.actorAllowedWorkspaces && prevWs.some((w) => !opts.actorAllowedWorkspaces!.includes(w))) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
      const nextFinalize = normalizeFinalizeSubset(record.finalizeWorkspaces, record.allowedWorkspaces);
      await c.query(
        `INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, allowed_workspaces = EXCLUDED.allowed_workspaces, finalize_workspaces = EXCLUDED.finalize_workspaces, is_admin = EXCLUDED.is_admin, updated_at = EXCLUDED.updated_at`,
        [norm, record.displayName, record.allowedWorkspaces, nextFinalize, record.isAdmin, record.createdAt, record.updatedAt],
      );
      const narrowed = Boolean(
        opts?.revokeSessions ||
        prevWs.some((w) => !record.allowedWorkspaces.includes(w)) ||
        prevFinalize.some((w) => !nextFinalize.includes(w)) ||
        (prevAdmin && !record.isAdmin),
      );
      return narrowed ? (await c.query('DELETE FROM user_sessions WHERE LOWER(email) = $1 RETURNING id', [norm])).rows.map((r) => String(r.id)) : [];
    });
  }
  async deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }> {
    const norm = email.trim().toLowerCase();
    return this.runAccessTx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [norm]);
      const cur = await c.query('SELECT allowed_workspaces FROM user_workspace_access WHERE email = $1 FOR UPDATE', [norm]);
      if (cur.rowCount && opts?.actorAllowedWorkspaces && ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []).some((w) => !opts.actorAllowedWorkspaces!.includes(w))) {
        throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
      }
      const deleted = ((await c.query('DELETE FROM user_workspace_access WHERE email = $1', [norm])).rowCount ?? 0) > 0;
      const revokedSessionIds = deleted && opts?.revokeSessions ? (await c.query('DELETE FROM user_sessions WHERE LOWER(email) = $1 RETURNING id', [norm])).rows.map((r) => String(r.id)) : [];
      return { deleted, revokedSessionIds };
    });
  }
  private mapBootRow(r: Record<string, unknown>): HubBootstrapStateRecord {
    return { ownerEmail: String(r.owner_email), ownerName: String(r.owner_name ?? ''), bootstrappedAt: r.bootstrapped_at instanceof Date ? r.bootstrapped_at.toISOString() : String(r.bootstrapped_at) };
  }
  async getBootstrapState(): Promise<HubBootstrapStateRecord | null> {
    const res = await this.pool.query('SELECT owner_email, owner_name, bootstrapped_at FROM hub_bootstrap_state WHERE id = 1');
    return res.rowCount ? this.mapBootRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null> {
    const email = input.ownerEmail.trim().toLowerCase(), name = input.ownerName.trim();
    return this.runAccessTx(async (c) => {
      await c.query('LOCK TABLE user_workspace_access IN SHARE ROW EXCLUSIVE MODE');
      const ins = await c.query(`INSERT INTO hub_bootstrap_state (id, owner_email, owner_name) SELECT 1, $1, $2 WHERE NOT EXISTS (SELECT 1 FROM user_workspace_access) ON CONFLICT (id) DO NOTHING RETURNING owner_email, owner_name, bootstrapped_at`, [email, name]);
      if ((ins.rowCount ?? 0) === 0) return null;
      await c.query(`INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at) VALUES ($1,$2,$3,ARRAY[]::TEXT[],TRUE,NOW(),NOW()) ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, allowed_workspaces = EXCLUDED.allowed_workspaces, finalize_workspaces = ARRAY[]::TEXT[], is_admin = TRUE, updated_at = NOW()`, [email, name, ['personal']]);
      return this.mapBootRow(ins.rows[0] as Record<string, unknown>);
    });
  }
  async saveMagicLinkToken(r: MagicLinkTokenRecord): Promise<void> {
    await this.pool.query('DELETE FROM magic_link_tokens WHERE expires_at <= NOW()');
    await this.pool.query(
      'INSERT INTO magic_link_tokens (token_hash, email, purpose, invite_code_hash, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [r.tokenHash, r.email, r.purpose, r.inviteCodeHash ?? null, r.expiresAt, r.createdAt],
    );
  }
  async consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null> {
    const res = await this.pool.query(
      'DELETE FROM magic_link_tokens WHERE token_hash = $1 AND expires_at > NOW() RETURNING token_hash, email, purpose, invite_code_hash, expires_at, created_at',
      [tokenHash],
    );
    if (!res.rowCount) return null;
    const r = res.rows[0] as Record<string, unknown>, iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return {
      tokenHash: String(r.token_hash), email: String(r.email), purpose: 'login',
      inviteCodeHash: typeof r.invite_code_hash === 'string' && r.invite_code_hash ? r.invite_code_hash : null,
      expiresAt: iso(r.expires_at), createdAt: iso(r.created_at),
    };
  }
  private mapBetaInviteRow(r: Record<string, unknown>): BetaInviteRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return {
      id: String(r.id), codeHash: String(r.code_hash), label: String(r.label ?? ''),
      maxUses: Number(r.max_uses ?? 1), usedCount: Number(r.used_count ?? 0),
      maxCouncils: Number(r.max_councils ?? 20), creditCapUsd: Number(r.credit_cap_usd ?? 20),
      perCouncilCapUsd: Number(r.per_council_cap_usd ?? 2), createdBy: String(r.created_by ?? ''),
      expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at), createdAt: iso(r.created_at) ?? new Date().toISOString(),
    };
  }
  async createBetaInvite(r: BetaInviteRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO beta_invites (id, code_hash, label, max_uses, used_count, max_councils, credit_cap_usd, per_council_cap_usd, created_by, expires_at, revoked_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [r.id, r.codeHash, r.label, r.maxUses, r.usedCount, r.maxCouncils, r.creditCapUsd, r.perCouncilCapUsd, r.createdBy, r.expiresAt, r.revokedAt, r.createdAt],
    );
  }
  async listBetaInvites(): Promise<BetaInviteRecord[]> {
    const res = await this.pool.query('SELECT * FROM beta_invites ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapBetaInviteRow(r as Record<string, unknown>));
  }
  async revokeBetaInvite(id: string): Promise<boolean> {
    const res = await this.pool.query('UPDATE beta_invites SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [id]);
    return (res.rowCount ?? 0) > 0;
  }
  async findActiveBetaInviteByCodeHash(codeHash: string): Promise<BetaInviteRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM beta_invites WHERE code_hash = $1 AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
      [codeHash],
    );
    return res.rowCount ? this.mapBetaInviteRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null> {
    const norm = input.email.trim().toLowerCase();
    if (!norm) return null;
    return this.runAccessTx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [norm]);
      const cur = await c.query(
        'SELECT email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at FROM user_workspace_access WHERE email = $1 FOR UPDATE',
        [norm],
      );
      if (cur.rowCount) {
        const rec = this.mapUserAccessRow(cur.rows[0] as Record<string, unknown>);
        return rec.allowedWorkspaces.length > 0 ? rec : null;
      }
      const prevQuota = await c.query('SELECT 1 FROM user_quotas WHERE email = $1 LIMIT 1', [norm]);
      if ((prevQuota.rowCount ?? 0) > 0) return null;
      let inviteId: string | null = null;
      let quotaCfg = input.defaultQuota;
      if (input.inviteCodeHash) {
        const invRes = await c.query(
          `UPDATE beta_invites SET used_count = used_count + 1
           WHERE code_hash = $1 AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > NOW())
           RETURNING id, max_councils, credit_cap_usd, per_council_cap_usd`,
          [input.inviteCodeHash],
        );
        if ((invRes.rowCount ?? 0) > 0) {
          const row = invRes.rows[0] as Record<string, unknown>;
          inviteId = String(row.id);
          quotaCfg = { maxCouncils: Number(row.max_councils), creditCapUsd: Number(row.credit_cap_usd), perCouncilCapUsd: Number(row.per_council_cap_usd) };
        } else if (!input.allowOpenBeta) {
          return null;
        }
      } else if (!input.allowOpenBeta) {
        return null;
      }
      let wsId: WorkspaceId | null = null;
      for (let i = 0; i < 5; i += 1) {
        const candidate: WorkspaceId = `u_${randomBytes(6).toString('hex')}`;
        const insWs = await c.query('INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id', [candidate, 'Personal']);
        if ((insWs.rowCount ?? 0) > 0) { wsId = candidate; break; }
      }
      if (!wsId) throw new Error('Failed to allocate unique workspace ID');
      const now = new Date().toISOString(), displayName = input.displayName.trim().slice(0, 120);
      await c.query(
        `INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at) VALUES ($1,$2,$3,$4,FALSE,$5,$6)`,
        [norm, displayName, [wsId], [wsId], now, now],
      );
      await c.query(
        `INSERT INTO user_quotas (email, workspace_id, invite_id, max_councils, credit_cap_usd, per_council_cap_usd, councils_used, spend_usd, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8)`,
        [norm, wsId, inviteId, quotaCfg.maxCouncils, quotaCfg.creditCapUsd, quotaCfg.perCouncilCapUsd, now, now],
      );
      return { email: norm, displayName, allowedWorkspaces: [wsId], finalizeWorkspaces: [wsId], isAdmin: false, createdAt: now, updatedAt: now };
    });
  }

  async saveSubscription(sub: Sep3415Subscription): Promise<void> {
    await this.ensureWorkspaces([sub.workspaceId]);
    await this.pool.query(
      `INSERT INTO sep3415_subscriptions (id, workspace_id, council_id, seat_id, token_id, is_admin, event_types, webhook_url, signing_secret, active, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET active = EXCLUDED.active, event_types = EXCLUDED.event_types`,
      [
        sub.id,
        sub.workspaceId,
        sub.councilId,
        sub.seatId,
        sub.tokenId ?? null,
        Boolean(sub.isAdmin),
        sub.eventTypes,
        sub.webhookUrl,
        sub.signingSecret,
        sub.active,
        sub.createdAt,
      ],
    );
  }

  async listSubscriptions(councilId?: string, workspaceId?: WorkspaceId): Promise<Sep3415Subscription[]> {
    const clauses = ['active = TRUE'];
    const params: unknown[] = [];
    if (workspaceId !== undefined) {
      params.push(workspaceId);
      clauses.push(`workspace_id = $${params.length}`);
    }
    if (councilId !== undefined) {
      params.push(councilId);
      clauses.push(`(council_id IS NULL OR council_id = $${params.length})`);
    }
    const res = await this.pool.query(`SELECT * FROM sep3415_subscriptions WHERE ${clauses.join(' AND ')}`, params);
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      councilId: r.council_id,
      seatId: r.seat_id,
      tokenId: r.token_id ?? null,
      isAdmin: Boolean(r.is_admin),
      eventTypes: r.event_types,
      webhookUrl: r.webhook_url,
      signingSecret: r.signing_secret,
      active: r.active,
      createdAt: r.created_at,
    }));
  }

  async deleteSubscription(
    id: string,
    scope?: { workspaceId: WorkspaceId; councilId: string | null; seatId: string; isOwner: boolean; isGlobalAdmin: boolean },
  ): Promise<boolean> {
    if (!scope || scope.isGlobalAdmin) {
      const res = await this.pool.query('DELETE FROM sep3415_subscriptions WHERE id = $1', [id]);
      return (res.rowCount ?? 0) > 0;
    }
    const clauses = ['id = $1', 'workspace_id = $2'];
    const params: unknown[] = [id, scope.workspaceId];
    if (scope.councilId !== null) {
      params.push(scope.councilId);
      clauses.push(`council_id = $${params.length}`);
    }
    if (!scope.isOwner) {
      params.push(scope.seatId);
      clauses.push(`seat_id = $${params.length}`);
    }
    const res = await this.pool.query(`DELETE FROM sep3415_subscriptions WHERE ${clauses.join(' AND ')}`, params);
    return (res.rowCount ?? 0) > 0;
  }

  private mapAttachmentRow(r: Record<string, unknown>): StoredAttachmentFile {
    return {
      id: String(r.id),
      councilId: String(r.council_id),
      workspaceId: r.workspace_id as WorkspaceId,
      filename: String(r.filename),
      mimeType: String(r.mime_type) as AllowedAttachmentMime,
      sizeBytes: Number(r.size_bytes),
      sha256: String(r.sha256),
      dataBytes: Buffer.isBuffer(r.data_bytes) ? Buffer.from(r.data_bytes) : Buffer.from(r.data_bytes as Uint8Array),
      ...(typeof r.extracted_text === 'string' ? { extractedText: r.extracted_text } : {}),
      exifStripped: Boolean(r.exif_stripped),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    };
  }

  async getAttachmentFile(councilId: string, attachmentId: string): Promise<StoredAttachmentFile | null> {
    const res = await this.pool.query('SELECT * FROM council_files WHERE council_id = $1 AND id = $2', [councilId, attachmentId]);
    return res.rowCount ? this.mapAttachmentRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async listAttachmentFiles(councilId: string): Promise<StoredAttachmentFile[]> {
    const res = await this.pool.query('SELECT * FROM council_files WHERE council_id = $1 ORDER BY created_at ASC', [councilId]);
    return res.rows.map((r) => this.mapAttachmentRow(r as Record<string, unknown>));
  }

  private mapRunnerTokenRow(r: Record<string, unknown>): RunnerTokenRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return {
      id: String(r.id), tokenHash: String(r.token_hash), workspaceId: r.workspace_id as WorkspaceId,
      label: String(r.label ?? ''), createdBy: String(r.created_by),
      revokedAt: iso(r.revoked_at), lastSeenAt: iso(r.last_seen_at), createdAt: iso(r.created_at) ?? new Date().toISOString(),
    };
  }
  async saveRunnerPairingCode(record: RunnerPairingCodeRecord): Promise<boolean> {
    await this.ensureWorkspaces([record.workspaceId]);
    await this.pool.query('DELETE FROM runner_pairing_codes WHERE expires_at <= NOW()');
    const res = await this.pool.query('INSERT INTO runner_pairing_codes (code_hash, workspace_id, created_by, expires_at, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (code_hash) DO NOTHING RETURNING code_hash',
      [record.codeHash, record.workspaceId, record.createdBy, record.expiresAt, record.createdAt]);
    return (res.rowCount ?? 0) > 0;
  }
  async consumeRunnerPairingCode(codeHash: string): Promise<RunnerPairingCodeRecord | null> {
    const res = await this.pool.query('DELETE FROM runner_pairing_codes WHERE code_hash = $1 AND expires_at > NOW() RETURNING code_hash, workspace_id, created_by, expires_at, created_at', [codeHash]);
    if (!res.rowCount) return null;
    const r = res.rows[0] as Record<string, unknown>, iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return { codeHash: String(r.code_hash), workspaceId: r.workspace_id as WorkspaceId, createdBy: String(r.created_by), expiresAt: iso(r.expires_at), createdAt: iso(r.created_at) };
  }
  async saveRunnerToken(record: RunnerTokenRecord): Promise<void> {
    await this.ensureWorkspaces([record.workspaceId]);
    await this.pool.query('INSERT INTO runner_tokens (id, token_hash, workspace_id, label, created_by, revoked_at, last_seen_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [record.id, record.tokenHash, record.workspaceId, record.label, record.createdBy, record.revokedAt, record.lastSeenAt, record.createdAt]);
  }
  async findRunnerTokenByHash(tokenHash: string): Promise<RunnerTokenRecord | null> {
    const res = await this.pool.query('SELECT * FROM runner_tokens WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash]);
    return res.rowCount ? this.mapRunnerTokenRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async listRunnerTokens(workspaceId?: WorkspaceId): Promise<RunnerTokenRecord[]> {
    const res = await this.pool.query(
      workspaceId ? 'SELECT * FROM runner_tokens WHERE revoked_at IS NULL AND workspace_id = $1 ORDER BY created_at DESC' : 'SELECT * FROM runner_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC',
      workspaceId ? [workspaceId] : [],
    );
    return res.rows.map((r) => this.mapRunnerTokenRow(r as Record<string, unknown>));
  }
  async touchRunnerTokenLastSeen(id: string): Promise<void> {
    await this.pool.query('UPDATE runner_tokens SET last_seen_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [id]);
  }
  async revokeRunnerToken(id: string, workspaceId?: WorkspaceId): Promise<boolean> {
    const res = await this.pool.query(
      workspaceId ? 'UPDATE runner_tokens SET revoked_at = NOW() WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL' : 'UPDATE runner_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
      workspaceId ? [id, workspaceId] : [id],
    );
    return (res.rowCount ?? 0) > 0;
  }
  async getWorkspaceSettings(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null> {
    const res = await this.pool.query(
      'SELECT workspace_id, anthropic_model, openai_model, gemini_model, share_global_leaderboard, updated_by, updated_at FROM workspace_settings WHERE workspace_id = $1',
      [workspaceId],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0] as Record<string, unknown>;
    return {
      workspaceId: r.workspace_id as WorkspaceId,
      anthropicModel: typeof r.anthropic_model === 'string' && r.anthropic_model ? r.anthropic_model : null,
      openaiModel: typeof r.openai_model === 'string' && r.openai_model ? r.openai_model : null,
      geminiModel: typeof r.gemini_model === 'string' && r.gemini_model ? r.gemini_model : null,
      shareGlobalLeaderboard: Boolean(r.share_global_leaderboard),
      updatedBy: String(r.updated_by ?? ''),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }

  async upsertWorkspaceSettings(record: WorkspaceSettingsRecord): Promise<void> {
    await this.ensureWorkspaces([record.workspaceId]);
    await this.pool.query(
      `INSERT INTO workspace_settings (workspace_id, anthropic_model, openai_model, gemini_model, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (workspace_id) DO UPDATE SET
         anthropic_model = EXCLUDED.anthropic_model,
         openai_model = EXCLUDED.openai_model,
         gemini_model = EXCLUDED.gemini_model,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [record.workspaceId, record.anthropicModel, record.openaiModel, record.geminiModel, record.updatedBy, record.updatedAt],
    );
  }
  async setWorkspaceGlobalLeaderboard(workspaceId: WorkspaceId, enabled: boolean, updatedBy: string, updatedAt: string): Promise<void> {
    await this.ensureWorkspaces([workspaceId]);
    await this.pool.query(
      `INSERT INTO workspace_settings (workspace_id, share_global_leaderboard, updated_by, updated_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (workspace_id) DO UPDATE SET
         share_global_leaderboard = EXCLUDED.share_global_leaderboard,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [workspaceId, enabled, updatedBy, updatedAt],
    );
  }
  async listGlobalLeaderboardWorkspaces(): Promise<WorkspaceId[]> {
    const res = await this.pool.query('SELECT workspace_id FROM workspace_settings WHERE share_global_leaderboard = TRUE');
    return res.rows.map((r) => String((r as Record<string, unknown>).workspace_id) as WorkspaceId);
  }
  private mapShareLinkRow(r: Record<string, unknown>): ShareLinkRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return {
      id: String(r.id), tokenHash: String(r.token_hash), councilId: String(r.council_id), workspaceId: r.workspace_id as WorkspaceId,
      mode: r.mode === 'dossier' ? 'dossier' : 'executive', createdBy: String(r.created_by),
      expiresAt: iso(r.expires_at) ?? '', revokedAt: iso(r.revoked_at), createdAt: iso(r.created_at) ?? new Date().toISOString(),
    };
  }
  async saveShareLink(record: ShareLinkRecord): Promise<void> {
    await this.pool.query(
      'INSERT INTO share_links (id, token_hash, council_id, workspace_id, mode, created_by, expires_at, revoked_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [record.id, record.tokenHash, record.councilId, record.workspaceId, record.mode, record.createdBy, record.expiresAt, record.revokedAt, record.createdAt],
    );
  }
  async findActiveShareLinkByHash(tokenHash: string): Promise<ShareLinkRecord | null> {
    const res = await this.pool.query('SELECT * FROM share_links WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()', [tokenHash]);
    return res.rowCount ? this.mapShareLinkRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async listActiveShareLinks(councilId: string, workspaceId: WorkspaceId): Promise<ShareLinkRecord[]> {
    const res = await this.pool.query('SELECT * FROM share_links WHERE council_id = $1 AND workspace_id = $2 AND revoked_at IS NULL AND expires_at > NOW() ORDER BY created_at DESC', [councilId, workspaceId]);
    return res.rows.map((r) => this.mapShareLinkRow(r as Record<string, unknown>));
  }
  async revokeShareLink(id: string, councilId: string, workspaceId: WorkspaceId): Promise<boolean> {
    const res = await this.pool.query('UPDATE share_links SET revoked_at = NOW() WHERE id = $1 AND council_id = $2 AND workspace_id = $3 AND revoked_at IS NULL', [id, councilId, workspaceId]);
    return (res.rowCount ?? 0) > 0;
  }
  async getWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<WorkspaceGoogleDocsAuthRecord | null> {
    const res = await this.pool.query('SELECT workspace_id, account_email, encrypted_refresh_token, folder_id, connected_by, updated_at FROM workspace_google_docs_auth WHERE workspace_id = $1', [workspaceId]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0] as Record<string, unknown>;
    return { workspaceId: r.workspace_id as WorkspaceId, accountEmail: String(r.account_email ?? ''), encryptedRefreshToken: String(r.encrypted_refresh_token), folderId: typeof r.folder_id === 'string' && r.folder_id.trim() ? r.folder_id.trim() : null, connectedBy: String(r.connected_by ?? ''), updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at) };
  }
  async upsertWorkspaceGoogleDocsAuth(r: WorkspaceGoogleDocsAuthRecord): Promise<void> {
    await this.ensureWorkspaces([r.workspaceId]);
    await this.pool.query(`INSERT INTO workspace_google_docs_auth (workspace_id, account_email, encrypted_refresh_token, folder_id, connected_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id) DO UPDATE SET account_email=EXCLUDED.account_email, encrypted_refresh_token=EXCLUDED.encrypted_refresh_token, folder_id=EXCLUDED.folder_id, connected_by=EXCLUDED.connected_by, updated_at=EXCLUDED.updated_at`, [r.workspaceId, r.accountEmail, r.encryptedRefreshToken, r.folderId, r.connectedBy, r.updatedAt]);
  }
  async deleteWorkspaceGoogleDocsAuth(workspaceId: WorkspaceId): Promise<boolean> { return ((await this.pool.query('DELETE FROM workspace_google_docs_auth WHERE workspace_id = $1', [workspaceId])).rowCount ?? 0) > 0; }
  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const res = await this.pool.query("SELECT id, display_name FROM workspaces ORDER BY (id = 'personal') DESC, id ASC");
    return res.rows.map((r) => ({ id: String(r.id) as WorkspaceId, displayName: String(r.display_name || formatWorkspaceLabel(String(r.id))) }));
  }
  async ensureWorkspaces(workspaces: Array<WorkspaceId | WorkspaceRecord>): Promise<void> {
    for (const item of workspaces) {
      const id = typeof item === 'string' ? item : item.id;
      const displayName = typeof item === 'string' ? formatWorkspaceLabel(id) : (item.displayName.trim() || formatWorkspaceLabel(id));
      await this.pool.query('INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, displayName]);
    }
  }
  async createWorkspaceIfAbsent(
    workspace: WorkspaceRecord,
    grantToOwner?: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): Promise<boolean> {
    const displayName = workspace.displayName.trim() || formatWorkspaceLabel(workspace.id);
    return this.runAccessTx(async (c) => {
      await c.query('LOCK TABLE user_workspace_access IN SHARE ROW EXCLUSIVE MODE');
      const inUse = await c.query('SELECT 1 FROM user_workspace_access WHERE $1 = ANY(allowed_workspaces) LIMIT 1', [workspace.id]);
      if ((inUse.rowCount ?? 0) > 0) return false;
      let ownerGrant: { norm: string; ownerName: string; nextWs: WorkspaceId[] } | null = null;
      if (grantToOwner) {
        const norm = grantToOwner.email.trim().toLowerCase();
        const cur = await c.query('SELECT display_name, allowed_workspaces, is_admin FROM user_workspace_access WHERE email = $1 FOR UPDATE', [norm]);
        if (cur.rowCount && (!cur.rows[0].is_admin || ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []).length === 0)) {
          throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
        }
        const baseWs: WorkspaceId[] = cur.rowCount ? ((cur.rows[0].allowed_workspaces as WorkspaceId[]) ?? []) : grantToOwner.fallbackWorkspaces;
        if (baseWs.length === 0) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
        ownerGrant = {
          norm,
          ownerName: cur.rowCount ? String(cur.rows[0].display_name ?? '') : grantToOwner.displayName,
          nextWs: baseWs.includes(workspace.id) ? [...baseWs] : [...baseWs, workspace.id],
        };
      }
      const res = await c.query(
        'INSERT INTO workspaces (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id',
        [workspace.id, displayName],
      );
      if ((res.rowCount ?? 0) === 0) return false;
      if (ownerGrant) {
        await c.query(
          `INSERT INTO user_workspace_access (email, display_name, allowed_workspaces, finalize_workspaces, is_admin, created_at, updated_at)
           VALUES ($1,$2,$3,ARRAY[]::TEXT[],TRUE,NOW(),NOW())
           ON CONFLICT (email) DO UPDATE SET allowed_workspaces = EXCLUDED.allowed_workspaces, finalize_workspaces = ARRAY[]::TEXT[], updated_at = NOW()`,
          [ownerGrant.norm, ownerGrant.ownerName, ownerGrant.nextWs],
        );
      }
      return true;
    });
  }
  async deleteEmptyWorkspace(id: WorkspaceId): Promise<'deleted' | 'not_found' | 'not_empty'> {
    if (id === 'personal') return 'not_empty';
    return this.runAccessTx(async (c) => {
      await c.query('LOCK TABLE user_workspace_access, user_sessions, oauth_codes, seat_tokens IN SHARE ROW EXCLUSIVE MODE');
      const exists = await c.query('SELECT drive_folder_id, google_account, standing_context FROM workspaces WHERE id = $1 FOR UPDATE', [id]);
      if ((exists.rowCount ?? 0) === 0) return 'not_found';
      const wsRow = exists.rows[0] as { drive_folder_id?: unknown; google_account?: unknown; standing_context?: unknown };
      if (
        (typeof wsRow.drive_folder_id === 'string' && wsRow.drive_folder_id.trim()) ||
        (typeof wsRow.google_account === 'string' && wsRow.google_account.trim()) ||
        (typeof wsRow.standing_context === 'string' && wsRow.standing_context.trim())
      ) {
        return 'not_empty';
      }
      const checks = [
        c.query('SELECT 1 FROM councils WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM projects WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM council_files WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM seat_runs WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM seat_tokens WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM oauth_codes WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM sep3415_subscriptions WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM runner_pairing_codes WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM runner_tokens WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM workspace_settings WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM share_links WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM workspace_google_docs_auth WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM email_intake_jobs WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM push_subscriptions WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM user_quotas WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM hosted_spend_events WHERE workspace_id = $1 LIMIT 1', [id]),
        c.query('SELECT 1 FROM user_workspace_access WHERE $1 = ANY(allowed_workspaces) LIMIT 1', [id]),
        c.query('SELECT 1 FROM user_sessions WHERE $1 = ANY(allowed_workspaces) LIMIT 1', [id]),
      ];
      for (const r of await Promise.all(checks)) {
        if ((r.rowCount ?? 0) > 0) return 'not_empty';
      }
      const del = await c.query('DELETE FROM workspaces WHERE id = $1', [id]);
      return (del.rowCount ?? 0) > 0 ? 'deleted' : 'not_found';
    });
  }
  async getWorkspaceDriveFolderId(workspaceId: WorkspaceId): Promise<string | null> {
    const res = await this.pool.query('SELECT drive_folder_id FROM workspaces WHERE id = $1', [workspaceId]);
    const v = res.rowCount ? res.rows[0]?.drive_folder_id : null; return typeof v === 'string' && v.trim() ? v.trim() : null;
  }
  async getWorkspaceGoogleAccount(workspaceId: WorkspaceId): Promise<string | null> {
    const res = await this.pool.query('SELECT google_account FROM workspaces WHERE id = $1', [workspaceId]);
    const v = res.rowCount ? res.rows[0]?.google_account : null; return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
  }
  private mapEmailIntakeRow(r: Record<string, unknown>): EmailIntakeJobRecord {
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    return { id: String(r.id), providerMessageId: String(r.provider_message_id), councilId: typeof r.council_id === 'string' ? r.council_id : null, workspaceId: r.workspace_id as WorkspaceId, senderEmail: String(r.sender_email), recipientAlias: String(r.recipient_alias), replySubject: String(r.reply_subject), inReplyTo: typeof r.in_reply_to === 'string' ? r.in_reply_to : null, status: r.status as EmailIntakeJobStatus, error: typeof r.error === 'string' ? r.error : null, createdAt: iso(r.created_at) ?? new Date().toISOString(), sentAt: iso(r.sent_at) };
  }
  async createEmailIntakeJobIfAbsent(j: EmailIntakeJobRecord): Promise<boolean> {
    await this.ensureWorkspaces([j.workspaceId]);
    const res = await this.pool.query('INSERT INTO email_intake_jobs (id, provider_message_id, council_id, workspace_id, sender_email, recipient_alias, reply_subject, in_reply_to, status, error, created_at, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (provider_message_id) DO NOTHING RETURNING id', [j.id, j.providerMessageId, j.councilId, j.workspaceId, j.senderEmail, j.recipientAlias, j.replySubject, j.inReplyTo, j.status, j.error, j.createdAt, j.sentAt]);
    return (res.rowCount ?? 0) > 0;
  }
  async attachCouncilToEmailIntakeJob(jobId: string, councilId: string): Promise<void> { await this.pool.query('UPDATE email_intake_jobs SET council_id = $2 WHERE id = $1', [jobId, councilId]); }
  async deleteUnattachedEmailIntakeJob(jobId: string): Promise<void> { await this.pool.query('DELETE FROM email_intake_jobs WHERE id = $1 AND council_id IS NULL', [jobId]); }
  async claimEmailIntakeJobForCouncil(councilId: string): Promise<EmailIntakeJobRecord | null> {
    const res = await this.pool.query(`UPDATE email_intake_jobs SET status = 'sending' WHERE council_id = $1 AND status = 'queued' RETURNING *`, [councilId]);
    return res.rowCount ? this.mapEmailIntakeRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async markEmailIntakeJobStatus(jobId: string, status: 'sent' | 'failed' | 'blocked_pii', error: string | null = null): Promise<void> {
    await this.pool.query(`UPDATE email_intake_jobs SET status = $2, error = $3, sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE sent_at END WHERE id = $1`, [jobId, status, error]);
  }
  async savePushSubscription(r: PushSubscriptionRecord): Promise<boolean> {
    await this.ensureWorkspaces([r.workspaceId]);
    const res = await this.pool.query(`INSERT INTO push_subscriptions (id, user_email, workspace_id, endpoint, p256dh, auth_secret, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (endpoint) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, p256dh = EXCLUDED.p256dh, auth_secret = EXCLUDED.auth_secret WHERE LOWER(push_subscriptions.user_email) = LOWER(EXCLUDED.user_email) RETURNING id`, [r.id, r.userEmail.trim().toLowerCase(), r.workspaceId, r.endpoint, r.p256dh, r.authSecret, r.createdAt]);
    return (res.rowCount ?? 0) > 0;
  }
  async deletePushSubscription(endpoint: string, userEmail?: string): Promise<boolean> {
    const res = userEmail ? await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND LOWER(user_email) = LOWER($2)', [endpoint, userEmail.trim()]) : await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    return (res.rowCount ?? 0) > 0;
  }
  async listPushSubscriptionsForWorkspace(workspaceId: WorkspaceId): Promise<PushSubscriptionRecord[]> {
    const res = await this.pool.query('SELECT id, user_email, workspace_id, endpoint, p256dh, auth_secret, created_at FROM push_subscriptions WHERE workspace_id = $1 ORDER BY created_at DESC', [workspaceId]);
    return res.rows.map((r) => ({ id: String(r.id), userEmail: String(r.user_email), workspaceId: r.workspace_id as WorkspaceId, endpoint: String(r.endpoint), p256dh: String(r.p256dh), authSecret: String(r.auth_secret), createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at) }));
  }
  private mapQuotaRow(r: Record<string, unknown>): UserQuotaRecord {
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return {
      email: String(r.email), workspaceId: typeof r.workspace_id === 'string' && r.workspace_id ? (r.workspace_id as WorkspaceId) : null,
      inviteId: typeof r.invite_id === 'string' && r.invite_id ? r.invite_id : null,
      maxCouncils: Number(r.max_councils), creditCapUsd: Number(r.credit_cap_usd), perCouncilCapUsd: Number(r.per_council_cap_usd),
      councilsUsed: Number(r.councils_used), spendUsd: Number(r.spend_usd), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
  }
  async getUserQuota(email: string): Promise<UserQuotaRecord | null> {
    const res = await this.pool.query('SELECT * FROM user_quotas WHERE email = $1', [email.trim().toLowerCase()]);
    return res.rowCount ? this.mapQuotaRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async getUserQuotaByWorkspace(workspaceId: WorkspaceId): Promise<UserQuotaRecord | null> {
    const res = await this.pool.query('SELECT * FROM user_quotas WHERE workspace_id = $1 LIMIT 1', [workspaceId]);
    return res.rowCount ? this.mapQuotaRow(res.rows[0] as Record<string, unknown>) : null;
  }
  async upsertUserQuota(r: UserQuotaRecord): Promise<void> {
    const norm = r.email.trim().toLowerCase();
    if (r.workspaceId) await this.ensureWorkspaces([r.workspaceId]);
    await this.pool.query(
      `INSERT INTO user_quotas (email, workspace_id, invite_id, max_councils, credit_cap_usd, per_council_cap_usd, councils_used, spend_usd, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (email) DO UPDATE SET workspace_id=EXCLUDED.workspace_id, invite_id=EXCLUDED.invite_id, max_councils=EXCLUDED.max_councils, credit_cap_usd=EXCLUDED.credit_cap_usd, per_council_cap_usd=EXCLUDED.per_council_cap_usd, councils_used=EXCLUDED.councils_used, spend_usd=EXCLUDED.spend_usd, updated_at=EXCLUDED.updated_at`,
      [norm, r.workspaceId, r.inviteId, r.maxCouncils, r.creditCapUsd, r.perCouncilCapUsd, r.councilsUsed, r.spendUsd, r.createdAt, r.updatedAt],
    );
  }
  async reserveUserCouncilQuota(input: {
    email: string; workspaceId: WorkspaceId; isPaidCloud: boolean; maxActiveCouncils: number; maxPerHour: number;
  }): Promise<QuotaReserveOutcome> {
    const norm = input.email.trim().toLowerCase();
    return this.runAccessTx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`quota:${norm}`]);
      const qRes = await c.query('SELECT * FROM user_quotas WHERE email = $1 FOR UPDATE', [norm]);
      if (!qRes.rowCount) return { ok: true, quota: null, reserved: false };
      const q = this.mapQuotaRow(qRes.rows[0] as Record<string, unknown>);
      if (q.councilsUsed >= q.maxCouncils) return { ok: false, code: 'quota_councils_exhausted', quota: q };
      if (input.isPaidCloud && q.spendUsd >= q.creditCapUsd) return { ok: false, code: 'quota_credit_exhausted', quota: q };
      const activeRes = await c.query(
        `SELECT COUNT(*)::int AS n FROM councils WHERE workspace_id = $1 AND status IN ('briefed','round1_blind','synthesizing','critiquing','revising') AND COALESCE((state_json->>'paused')::boolean, FALSE) = FALSE`,
        [input.workspaceId],
      );
      if (Number(activeRes.rows[0]?.n ?? 0) >= input.maxActiveCouncils) return { ok: false, code: 'rate_limited_concurrent', quota: q };
      const hrRes = await c.query(
        `SELECT COUNT(*)::int AS n FROM event_log WHERE event_type = 'council.created' AND actor_seat_id IN ($1, $2) AND created_at >= NOW() - INTERVAL '1 hour'`,
        [norm, `email:${norm}`],
      );
      if (Number(hrRes.rows[0]?.n ?? 0) >= input.maxPerHour) return { ok: false, code: 'rate_limited_hourly', quota: q };
      const upd = await c.query('UPDATE user_quotas SET councils_used = councils_used + 1, updated_at = NOW() WHERE email = $1 RETURNING *', [norm]);
      return { ok: true, quota: this.mapQuotaRow(upd.rows[0] as Record<string, unknown>), reserved: true };
    });
  }
  async refundUserCouncilQuota(email: string): Promise<void> {
    await this.pool.query('UPDATE user_quotas SET councils_used = GREATEST(0, councils_used - 1), updated_at = NOW() WHERE email = $1', [email.trim().toLowerCase()]);
  }
  async claimHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; reserveUsd: number; dailyCapUsd: number;
  }): Promise<{ ok: true } | { ok: false; code: 'daily_cap' | 'credit_cap'; limitUsd: number }> {
    const safeReserve = Number.isFinite(input.reserveUsd) && input.reserveUsd > 0 ? input.reserveUsd : 0;
    return this.runAccessTx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('hosted_spend_global'))");
      const gRes = await c.query(
        `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE created_at >= NOW() - INTERVAL '24 hours'`,
      );
      if (Number(gRes.rows[0]?.total ?? 0) + safeReserve > input.dailyCapUsd) return { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
      const qRes = await c.query('SELECT credit_cap_usd, spend_usd FROM user_quotas WHERE workspace_id = $1 FOR UPDATE', [input.workspaceId]);
      if (qRes.rowCount) {
        const wsRes = await c.query(
          `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE workspace_id = $1 AND status = 'reserved' AND created_at >= NOW() - INTERVAL '24 hours'`,
          [input.workspaceId],
        );
        const cap = Number(qRes.rows[0].credit_cap_usd), spent = Number(qRes.rows[0].spend_usd);
        if (spent + Number(wsRes.rows[0]?.total ?? 0) + safeReserve > cap) return { ok: false, code: 'credit_cap', limitUsd: cap };
      }
      const ins = await c.query(
        `INSERT INTO hosted_spend_events (id, workspace_id, council_id, cost_usd, status, created_at) VALUES ($1,$2,$3,$4,'reserved',NOW()) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [input.reservationId, input.workspaceId, input.councilId, safeReserve],
      );
      return (ins.rowCount ?? 0) > 0 ? { ok: true } : { ok: false, code: 'daily_cap', limitUsd: input.dailyCapUsd };
    });
  }
  async settleHostedSpendReservation(input: {
    reservationId: string; workspaceId: WorkspaceId; councilId: string; actualCostUsd: number;
  }): Promise<void> {
    const cost = Number.isFinite(input.actualCostUsd) && input.actualCostUsd > 0 ? input.actualCostUsd : 0;
    await this.runAccessTx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('hosted_spend_global'))");
      if (cost <= 0) {
        await c.query(`DELETE FROM hosted_spend_events WHERE id = $1 AND status = 'reserved'`, [input.reservationId]);
        return;
      }
      const prev = await c.query('SELECT status FROM hosted_spend_events WHERE id = $1 FOR UPDATE', [input.reservationId]);
      if (prev.rowCount && prev.rows[0].status === 'settled') return;
      await c.query(
        `INSERT INTO hosted_spend_events (id, workspace_id, council_id, cost_usd, status, created_at) VALUES ($1,$2,$3,$4,'settled',NOW())
         ON CONFLICT (id) DO UPDATE SET cost_usd = EXCLUDED.cost_usd, status = 'settled', created_at = NOW() WHERE hosted_spend_events.status = 'reserved'`,
        [input.reservationId, input.workspaceId, input.councilId, cost],
      );
      await c.query('UPDATE user_quotas SET spend_usd = spend_usd + $1, updated_at = NOW() WHERE workspace_id = $2', [cost, input.workspaceId]);
    });
  }
  async recordHostedSpend(input: { workspaceId: WorkspaceId; councilId: string; costUsd: number }): Promise<void> {
    await this.settleHostedSpendReservation({ reservationId: `sp_${randomUUID().slice(0, 12)}`, ...input, actualCostUsd: input.costUsd });
  }
  async getGlobalHostedSpendLast24h(): Promise<number> {
    const res = await this.pool.query(
      `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total FROM hosted_spend_events WHERE created_at >= NOW() - INTERVAL '24 hours'`,
    );
    return Number(res.rows[0]?.total ?? 0);
  }
}
