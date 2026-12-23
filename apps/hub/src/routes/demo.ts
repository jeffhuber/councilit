import type { Express, Request, Response } from 'express';
import { computeAnalyticsLeaderboard, computeDecisionRoiSummary, ProblemCategorySchema } from '@councilit/shared';
import { getDemoShowcasePayload } from '../demo-data.js';

export function mountDemoRoutes(app: Express): void {
  app.get('/api/demo/councils', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    const base = getDemoShowcasePayload();
    const rawCat = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const parsed = rawCat ? ProblemCategorySchema.safeParse(rawCat) : null;
    if (parsed?.success) {
      res.json({
        councils: base.councils,
        leaderboard: computeAnalyticsLeaderboard(base.councils, { category: parsed.data }),
        roiSummary: computeDecisionRoiSummary(base.councils, { category: parsed.data }),
      });
      return;
    }
    res.json(base);
  });
}
