import { randomBytes } from 'node:crypto';
import { formatWorkspaceLabel, ProtocolError, type WorkspaceId } from '@councilit/shared';
import {
  normalizeFinalizeSubset,
  type BetaInviteRecord, type HubBootstrapStateRecord, type MagicLinkTokenRecord,
  type OAuthClientRecord, type OAuthCodeRecord, type ProvisionUserInput,
  type UserAccessOpts, type UserAccessRecord, type UserQuotaRecord,
  type UserSessionRecord, type WorkspaceRecord,
} from './store-types.js';

export interface MemoryAuthStoreDeps {
  hasWorkspaceInUse(id: WorkspaceId): boolean;
  setWorkspace(id: WorkspaceId, displayName: string): void;
  hasUserQuota(email: string): boolean;
  setUserQuota(record: UserQuotaRecord): void;
}

function isTimestampExpired(expiresAt: string, nowMs = Date.now()): boolean {
  const exp = Date.parse(expiresAt);
  return !Number.isFinite(exp) || exp <= nowMs;
}

function cloneSession(s: UserSessionRecord): UserSessionRecord {
  return {
    ...s,
    authMethod: s.authMethod ?? 'google',
    allowedWorkspaces: [...s.allowedWorkspaces],
    ...(s.finalizeWorkspaces ? { finalizeWorkspaces: [...s.finalizeWorkspaces] } : {}),
  };
}

function cloneUserAccess(u: UserAccessRecord): UserAccessRecord {
  return {
    ...u,
    allowedWorkspaces: [...u.allowedWorkspaces],
    finalizeWorkspaces: normalizeFinalizeSubset(u.finalizeWorkspaces, u.allowedWorkspaces),
  };
}

export class MemoryAuthStore {
  private oauthClients = new Map<string, OAuthClientRecord>();
  private oauthCodes = new Map<string, OAuthCodeRecord>();
  private userSessions = new Map<string, UserSessionRecord>();
  private userAccess = new Map<string, UserAccessRecord>();
  private magicLinkTokens = new Map<string, MagicLinkTokenRecord>();
  private betaInvites = new Map<string, BetaInviteRecord>();
  private bootstrapState: HubBootstrapStateRecord | null = null;

  constructor(private readonly deps: MemoryAuthStoreDeps) {}

  hasUserAccessForWorkspace(id: WorkspaceId): boolean {
    for (const u of this.userAccess.values()) if (u.allowedWorkspaces.includes(id)) return true;
    return false;
  }

  hasWorkspaceReference(id: WorkspaceId): boolean {
    if (this.hasUserAccessForWorkspace(id)) return true;
    for (const s of this.userSessions.values()) if (s.allowedWorkspaces.includes(id)) return true;
    for (const o of this.oauthCodes.values()) if (o.workspaceId === id) return true;
    return false;
  }

  grantWorkspaceToOwner(
    workspace: WorkspaceRecord,
    grantToOwner: { email: string; displayName: string; fallbackWorkspaces: WorkspaceId[] },
  ): void {
    const norm = grantToOwner.email.trim().toLowerCase();
    const existing = this.userAccess.get(norm);
    if (existing && (!existing.isAdmin || existing.allowedWorkspaces.length === 0)) {
      throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
    }
    const baseWs = existing?.allowedWorkspaces ?? grantToOwner.fallbackWorkspaces;
    if (baseWs.length === 0) throw new ProtocolError('FORBIDDEN_WORKSPACE', 'admin_revoked');
    const nextWs = baseWs.includes(workspace.id) ? [...baseWs] : [...baseWs, workspace.id];
    const now = new Date().toISOString();
    this.deps.setWorkspace(workspace.id, workspace.displayName.trim() || formatWorkspaceLabel(workspace.id));
    this.userAccess.set(norm, {
      email: norm, displayName: existing?.displayName ?? grantToOwner.displayName,
      allowedWorkspaces: nextWs, isAdmin: true, createdAt: existing?.createdAt ?? now, updatedAt: now,
    });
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
      if (isTimestampExpired(existing.expiresAt, now)) this.oauthCodes.delete(key);
    }
    this.oauthCodes.set(code.code, { ...code, scopes: [...code.scopes] });
  }
  async consumeOAuthCode(
    code: string,
    expected?: { clientId: string; redirectUri: string; codeChallenge: string },
  ): Promise<OAuthCodeRecord | null> {
    const entry = this.oauthCodes.get(code);
    if (!entry) return null;
    if (isTimestampExpired(entry.expiresAt)) {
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
      if (isTimestampExpired(existing.expiresAt, now)) this.userSessions.delete(key);
    }
    this.userSessions.set(session.id, cloneSession(session));
  }
  async findUserSession(id: string): Promise<UserSessionRecord | null> {
    const s = this.userSessions.get(id);
    if (!s) return null;
    if (isTimestampExpired(s.expiresAt)) {
      this.userSessions.delete(id);
      return null;
    }
    return cloneSession(s);
  }
  async deleteUserSession(id: string): Promise<void> { this.userSessions.delete(id); }
  async addWorkspaceToActiveSession(sessionId: string, workspaceId: WorkspaceId): Promise<void> {
    const s = this.userSessions.get(sessionId);
    if (!s || isTimestampExpired(s.expiresAt) || s.allowedWorkspaces.includes(workspaceId)) return;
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
    return [...this.userAccess.values()].sort((a, b) => a.email.localeCompare(b.email)).map(cloneUserAccess);
  }
  async countUserAccess(): Promise<number> { return this.userAccess.size; }
  async getUserAccess(email: string): Promise<UserAccessRecord | null> {
    const u = this.userAccess.get(email.trim().toLowerCase());
    return u ? cloneUserAccess(u) : null;
  }
  async upsertUserAccess(record: UserAccessRecord, opts?: UserAccessOpts): Promise<string[]> {
    const email = record.email.trim().toLowerCase();
    const existing = this.userAccess.get(email);
    const prevWs = existing ? existing.allowedWorkspaces : (opts?.envFallbackWorkspaces ?? []);
    const prevAdmin = existing ? existing.isAdmin : Boolean(opts?.envFallbackIsAdmin);
    const prevFinalize = existing
      ? normalizeFinalizeSubset(existing.finalizeWorkspaces, prevWs)
      : normalizeFinalizeSubset(opts?.envFallbackFinalizeWorkspaces, prevWs);
    if (opts?.actorAllowedWorkspaces && prevWs.some((w) => !opts.actorAllowedWorkspaces!.includes(w))) {
      throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
    }
    const nextFinalize = normalizeFinalizeSubset(record.finalizeWorkspaces, record.allowedWorkspaces);
    const narrowed = Boolean(
      opts?.revokeSessions ||
      prevWs.some((w) => !record.allowedWorkspaces.includes(w)) ||
      prevFinalize.some((w) => !nextFinalize.includes(w)) ||
      (prevAdmin && !record.isAdmin),
    );
    this.userAccess.set(email, {
      ...record, email, allowedWorkspaces: [...record.allowedWorkspaces],
      finalizeWorkspaces: nextFinalize, createdAt: existing?.createdAt ?? record.createdAt,
    });
    return narrowed ? this.deleteUserSessionsByEmail(email) : [];
  }
  async deleteUserAccess(email: string, opts?: UserAccessOpts): Promise<{ deleted: boolean; revokedSessionIds: string[] }> {
    const norm = email.trim().toLowerCase();
    const existing = this.userAccess.get(norm);
    if (existing && opts?.actorAllowedWorkspaces && existing.allowedWorkspaces.some((w) => !opts.actorAllowedWorkspaces!.includes(w))) {
      throw new ProtocolError('FORBIDDEN_WORKSPACE', 'forbidden_workspace');
    }
    const deleted = this.userAccess.delete(norm);
    return { deleted, revokedSessionIds: deleted && opts?.revokeSessions ? await this.deleteUserSessionsByEmail(norm) : [] };
  }

  async getBootstrapState(): Promise<HubBootstrapStateRecord | null> { return this.bootstrapState ? { ...this.bootstrapState } : null; }
  async completeBootstrapOnce(input: { ownerEmail: string; ownerName: string }): Promise<HubBootstrapStateRecord | null> {
    if (this.bootstrapState || this.userAccess.size > 0) return null;
    const now = new Date().toISOString();
    const email = input.ownerEmail.trim().toLowerCase();
    const name = input.ownerName.trim();
    this.bootstrapState = { ownerEmail: email, ownerName: name, bootstrappedAt: now };
    this.userAccess.set(email, {
      email, displayName: name, allowedWorkspaces: ['personal'], finalizeWorkspaces: [],
      isAdmin: true, createdAt: now, updatedAt: now,
    });
    return { ...this.bootstrapState };
  }

  async saveMagicLinkToken(record: MagicLinkTokenRecord): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.magicLinkTokens.entries()) if (isTimestampExpired(v.expiresAt, now)) this.magicLinkTokens.delete(k);
    this.magicLinkTokens.set(record.tokenHash, { ...record, inviteCodeHash: record.inviteCodeHash ?? null });
  }
  async consumeMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenRecord | null> {
    const e = this.magicLinkTokens.get(tokenHash);
    if (!e) return null;
    this.magicLinkTokens.delete(tokenHash);
    return isTimestampExpired(e.expiresAt) ? null : { ...e };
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
      if (inv.expiresAt && isTimestampExpired(inv.expiresAt, now)) return null;
      return { ...inv };
    }
    return null;
  }

  async provisionInvitedOrOpenUser(input: ProvisionUserInput): Promise<UserAccessRecord | null> {
    const email = input.email.trim().toLowerCase();
    if (!email) return null;
    const existing = this.userAccess.get(email);
    if (existing) return existing.allowedWorkspaces.length > 0 ? cloneUserAccess(existing) : null;
    // Fail closed if this email was previously provisioned and subsequently revoked.
    if (this.deps.hasUserQuota(email)) return null;
    let inviteId: string | null = null;
    let quotaCfg = input.defaultQuota;
    const nowMs = Date.now();
    const activeInv = input.inviteCodeHash
      ? [...this.betaInvites.values()].find(
          (i) => i.codeHash === input.inviteCodeHash && !i.revokedAt && i.usedCount < i.maxUses && (!i.expiresAt || !isTimestampExpired(i.expiresAt, nowMs)),
        )
      : undefined;
    if (activeInv) {
      inviteId = activeInv.id;
      quotaCfg = { maxCouncils: activeInv.maxCouncils, creditCapUsd: activeInv.creditCapUsd, perCouncilCapUsd: activeInv.perCouncilCapUsd };
    } else if (!input.allowOpenBeta) {
      return null;
    }
    let wsId: WorkspaceId = `u_${randomBytes(6).toString('hex')}`;
    for (let i = 0; i < 5 && this.deps.hasWorkspaceInUse(wsId); i += 1) wsId = `u_${randomBytes(6).toString('hex')}`;
    if (this.deps.hasWorkspaceInUse(wsId)) return null;
    if (activeInv) activeInv.usedCount += 1;
    const now = new Date().toISOString();
    this.deps.setWorkspace(wsId, 'Personal');
    const access: UserAccessRecord = {
      email, displayName: input.displayName.trim().slice(0, 120),
      allowedWorkspaces: [wsId], finalizeWorkspaces: [wsId], isAdmin: false, createdAt: now, updatedAt: now,
    };
    this.userAccess.set(email, access);
    this.deps.setUserQuota({
      email, workspaceId: wsId, inviteId, maxCouncils: quotaCfg.maxCouncils, creditCapUsd: quotaCfg.creditCapUsd,
      perCouncilCapUsd: quotaCfg.perCouncilCapUsd, councilsUsed: 0, spendUsd: 0, createdAt: now, updatedAt: now,
    });
    return cloneUserAccess(access);
  }
}
