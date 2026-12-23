import express, { type Express, type Request, type Response } from 'express';
import type { EmailIntakeService } from '../email-intake.js';

export function mountEmailIntakeRoutes(app: Express, emailIntake: EmailIntakeService): void {
  const rawJson = express.raw({ type: 'application/json', limit: '6mb' });
  app.post('/api/webhooks/email/inbound', (req: Request, res: Response) => {
    if (!emailIntake.isEnabled()) { res.status(503).json({ error: 'email_intake_not_configured' }); return; }
    rawJson(req, res, (err) => {
      if (err) { res.status(typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 400).json({ error: 'invalid_payload' }); return; }
      if (!Buffer.isBuffer(req.body)) { res.status(400).json({ error: 'expected_json_body' }); return; }
      void emailIntake.handleInboundWebhook(req.body, req.headers).then((r) => res.status(r.status).json(r.body)).catch(() => res.status(500).json({ error: 'email_intake_failed' }));
    });
  });
}
