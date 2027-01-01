import { ProtocolError, type Council, type Project, type WorkspaceId } from '@councilit/shared';
import type { StoredAttachmentFile } from './attachments.js';
import {
  classifyChairTokens, isTokenExpired,
  type ChairTokenProbeOptions, type ChairTokenReadiness, type CouncilFileOps, type SeatTokenRecord,
} from './store-types.js';

export function hydrateCouncil(council: Council): Council {
  const copy = structuredClone(council);
  if (copy.paused && !copy.pausedAt) {
    copy.pausedAt = copy.updatedAt;
  }
  copy.archived = Boolean(copy.archived);
  copy.archivedAt = copy.archived ? (copy.archivedAt ?? copy.updatedAt) : null;
  copy.projectId = copy.projectId ?? null;
  return copy;
}

const RUNNING_COUNCIL_STATUSES = new Set(['briefed', 'round1_blind', 'synthesizing', 'critiquing', 'revising']);
const ACTIVE_LEASE_STATUSES = new Set(['round1_blind', 'synthesizing', 'critiquing', 'revising']);

export interface MemoryCouncilRecordsStoreDeps {
  ensureWorkspace(id: WorkspaceId): void;
}

export class MemoryCouncilRecordsStore {
  private councils = new Map<string, Council>();
  private councilCreations: Array<{ actorSeatId: string; atMs: number }> = [];
  private projects = new Map<string, Project>();
  private tokens = new Map<string, SeatTokenRecord>();
  private attachmentFiles = new Map<string, StoredAttachmentFile>();

  constructor(private readonly deps: MemoryCouncilRecordsStoreDeps) {}

  hasWorkspaceRecords(id: WorkspaceId): boolean {
    for (const c of this.councils.values()) if (c.workspaceId === id) return true;
    for (const p of this.projects.values()) if (p.workspaceId === id) return true;
    for (const t of this.tokens.values()) if (t.workspaceId === id) return true;
    for (const f of this.attachmentFiles.values()) if (f.workspaceId === id) return true;
    return false;
  }

  countActiveRunningCouncils(workspaceId: WorkspaceId): number {
    return [...this.councils.values()].filter(
      (c) => c.workspaceId === workspaceId && !c.paused && RUNNING_COUNCIL_STATUSES.has(c.status),
    ).length;
  }

  countRecentCouncilCreations(normEmail: string, sinceMs: number): number {
    return this.councilCreations.filter(
      (e) => (e.actorSeatId === normEmail || e.actorSeatId === `email:${normEmail}`) && e.atMs >= sinceMs,
    ).length;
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
    this.deps.ensureWorkspace(council.workspaceId);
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
    return Array.from(this.councils.values())
      .filter(
        (c) =>
          c.status !== 'accepted' &&
          c.status !== 'killed' &&
          !c.paused &&
          (ACTIVE_LEASE_STATUSES.has(c.status) || c.assignments.some((a) => a.status === 'active')),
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
}
