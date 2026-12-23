import type { Express, Request, Response } from 'express';
import { DataClassSchema, recallDecisionMemory, WorkspaceIdSchema, type Council } from '@councilit/shared';
import type { WarRoomUser } from '../auth.js';
import type { CouncilStore } from '../store.js';

export interface MemoryRouteDeps {
  store: CouncilStore;
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
}

function filterByDataClass(councils: Council[], dataClass: 'public' | 'personal_nonsensitive' | 'confidential' | undefined): Council[] {
  if (dataClass === 'public') return councils.filter((c) => c.dataClass === 'public');
  return councils;
}

export function mountMemoryRoutes(app: Express, { store, requireWarRoomUser }: MemoryRouteDeps): void {
  app.get('/api/memory/recall', async (req: Request, res: Response) => {
    const user = await requireWarRoomUser(req, res, false);
    if (!user) return;
    const rawWs = typeof req.query.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    const parsedWs = WorkspaceIdSchema.safeParse(rawWs);
    if (!parsedWs.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    const workspaceId = parsedWs.data;
    if (!user.allowedWorkspaces.includes(workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    if (req.query.q !== undefined && typeof req.query.q !== 'string') { res.status(400).json({ error: 'invalid_query' }); return; }
    if (req.query.projectId !== undefined && typeof req.query.projectId !== 'string') { res.status(400).json({ error: 'invalid_project_id' }); return; }

    let limit: number | undefined;
    if (req.query.limit !== undefined) {
      if (typeof req.query.limit !== 'string' || !/^\d+$/.test(req.query.limit.trim())) {
        res.status(400).json({ error: 'invalid_limit' });
        return;
      }
      const parsedLimit = Number.parseInt(req.query.limit.trim(), 10);
      if (parsedLimit < 1 || parsedLimit > 5) { res.status(400).json({ error: 'invalid_limit' }); return; }
      limit = parsedLimit;
    }

    let includeConfidential = false;
    if (req.query.includeConfidential !== undefined) {
      if (req.query.includeConfidential !== 'true' && req.query.includeConfidential !== 'false') {
        res.status(400).json({ error: 'invalid_include_confidential' });
        return;
      }
      includeConfidential = req.query.includeConfidential === 'true';
    }

    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : undefined;
    const matches = recallDecisionMemory(await store.listCouncils(workspaceId), { workspaceId, projectId, text: q, limit, includeConfidential });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ matches });
  });

  app.post('/api/memory/recall', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const user = await requireWarRoomUser(req, res, true);
    if (!user) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const parsedWs = WorkspaceIdSchema.safeParse(typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '');
    if (!parsedWs.success) { res.status(400).json({ error: 'invalid_workspace' }); return; }
    const workspaceId = parsedWs.data;
    if (!user.allowedWorkspaces.includes(workspaceId)) { res.status(403).json({ error: 'forbidden_workspace' }); return; }
    const parsedClass = body.dataClass !== undefined ? DataClassSchema.safeParse(body.dataClass) : null;
    if (parsedClass && !parsedClass.success) { res.status(400).json({ error: 'invalid_data_class' }); return; }
    const dataClass = parsedClass?.success ? parsedClass.data : undefined;
    const q = typeof body.q === 'string' ? body.q.slice(0, 8000) : '';
    const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
    const rawLimit = typeof body.limit === 'number' && Number.isInteger(body.limit) ? body.limit : 3;
    const limit = Math.max(1, Math.min(5, rawLimit));
    const includeConfidential = dataClass === 'confidential' || body.includeConfidential === true;
    const scoped = filterByDataClass(await store.listCouncils(workspaceId), dataClass);
    const matches = recallDecisionMemory(scoped, { workspaceId, projectId, text: q, limit, includeConfidential });
    res.json({ matches });
  });
}
