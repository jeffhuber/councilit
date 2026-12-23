import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { CreateProjectInputSchema, UpdateProjectInputSchema, type Project, type WorkspaceId } from '@councilit/shared';
import type { WarRoomUser } from '../auth.js';
import type { CouncilStore } from '../store.js';

export interface ProjectRouteDeps {
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  resolveAllowedWorkspace: (user: WarRoomUser, rawWs: unknown, res: Response) => WorkspaceId | null | undefined;
}

export function mountProjectRoutes(app: Express, { store, requireWarRoomUser, resolveAllowedWorkspace }: ProjectRouteDeps): void {
  // Workspace-scoped Projects CRUD API
  app.get('/api/projects', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res);
    if (!user) return;
    const ws = resolveAllowedWorkspace(user, req.query.workspace, res);
    if (ws === null) return;
    const all = await store.listProjects(ws);
    const projects = ws ? all : all.filter((p) => user.allowedWorkspaces.includes(p.workspaceId));
    res.json({ projects });
  });

  app.post('/api/projects', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const requestedWs = rawBody.workspaceId === undefined ? (user.allowedWorkspaces[0] ?? 'personal') : rawBody.workspaceId;
    if (typeof requestedWs !== 'string' || !requestedWs.trim()) {
      res.status(400).json({ error: 'invalid_workspace' });
      return;
    }
    const resolvedWs = resolveAllowedWorkspace(user, requestedWs, res);
    if (!resolvedWs) return;
    const parsed = CreateProjectInputSchema.safeParse({ ...rawBody, workspaceId: resolvedWs });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid project payload' });
      return;
    }
    const now = new Date().toISOString();
    const project: Project = {
      id: `prj_${randomUUID().slice(0, 12)}`,
      workspaceId: resolvedWs,
      name: parsed.data.name,
      description: parsed.data.description,
      color: parsed.data.color,
      icon: parsed.data.icon,
      defaultContext: parsed.data.defaultContext,
      defaultConstraints: parsed.data.defaultConstraints,
      createdAt: now,
      updatedAt: now,
    };
    await store.createProject(project);
    res.status(201).json({ project });
  });

  app.patch('/api/projects/:id', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const existing = await store.getProject(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!user.allowedWorkspaces.includes(existing.workspaceId)) {
      res.status(403).json({ error: 'forbidden_workspace' });
      return;
    }
    const parsed = UpdateProjectInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid project update' });
      return;
    }
    const prevMs = Date.parse(existing.updatedAt);
    const nowMs = Date.now();
    const updated: Project = {
      ...existing,
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
      ...(parsed.data.color !== undefined ? { color: parsed.data.color } : {}),
      ...(parsed.data.icon !== undefined ? { icon: parsed.data.icon } : {}),
      ...(parsed.data.defaultContext !== undefined ? { defaultContext: parsed.data.defaultContext } : {}),
      ...(parsed.data.defaultConstraints !== undefined ? { defaultConstraints: parsed.data.defaultConstraints } : {}),
      updatedAt: new Date(Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs).toISOString(),
    };
    const ok = await store.updateProject(updated, existing.updatedAt);
    if (!ok) {
      res.status(409).json({ error: 'project_modified_concurrently' });
      return;
    }
    res.json({ project: updated });
  });

  app.delete('/api/projects/:id', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const existing = await store.getProject(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!user.allowedWorkspaces.includes(existing.workspaceId)) {
      res.status(403).json({ error: 'forbidden_workspace' });
      return;
    }
    await store.deleteProject(existing.id);
    res.json({ ok: true, id: existing.id });
  });
}
