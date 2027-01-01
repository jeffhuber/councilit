import express, { type Express, type Request, type Response } from 'express';
import { DataClassSchema, ProtocolError, type DataClass } from '@councilit/shared';
import type { WarRoomUser } from '../auth.js';
import { ALLOWED_VIDEO_MIMES, extractVideoEvidence, isAllowedVideoMime, MAX_CONCURRENT_VIDEO_JOBS, MAX_VIDEO_UPLOAD_BYTES } from '../video-intake.js';

export interface VideoIntakeRouteDeps {
  requireWarRoomUser: (req: Request, res: Response, isMutation?: boolean) => Promise<WarRoomUser | null>;
  openaiApiKey?: string;
  fetchImpl?: typeof fetch;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const TRANSCRIBE_WINDOW_MS = 3_600_000, MAX_TRANSCRIPTIONS_PER_HOUR = 10;

const runParser = (parser: express.RequestHandler, req: Request, res: Response): Promise<boolean> =>
  new Promise((resolve) => parser(req, res, (err) => {
    if (!err) { resolve(true); return; }
    res.status(typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 400).json({ error: err instanceof Error ? err.message : 'Invalid video upload payload.' });
    resolve(false);
  }));

const parseDataClass = (raw: unknown): DataClass | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = DataClassSchema.safeParse(raw);
  if (!parsed.success) throw new ProtocolError('INVALID_VIDEO', 'Invalid dataClass value.');
  return parsed.data;
};

const parseMaxFrames = (raw: unknown): number | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(num) || num < 1) throw new ProtocolError('INVALID_VIDEO', 'maxFrames must be a positive integer.');
  return num;
};

const mapVideoErrorStatus = (err: unknown): number => {
  if (!(err instanceof ProtocolError)) return 400;
  if (err.code === 'VIDEO_TOO_LARGE') return 413;
  if (err.code === 'VIDEO_BUSY') return 429;
  if (err.code === 'VIDEO_TOO_LONG' || err.code === 'VIDEO_TIMEOUT') return 422;
  if (err.code === 'VIDEO_TRANSCRIBE_FORBIDDEN') return 403;
  return err.code === 'VIDEO_TOOL_UNAVAILABLE' ? 503 : 400;
};

export function mountVideoIntakeRoutes(app: Express, deps: VideoIntakeRouteDeps): void {
  const videoJsonParser = express.json({ limit: '140mb' });
  const videoRawParser = express.raw({ type: [...ALLOWED_VIDEO_MIMES, 'application/octet-stream'], limit: `${Math.ceil((MAX_VIDEO_UPLOAD_BYTES + 1024 * 1024) / (1024 * 1024))}mb` });
  let inFlightUploads = 0;
  const transcribeHistory = new Map<string, number[]>();
  const claimTranscribeQuota = (actorId: string): boolean => {
    const now = Date.now();
    const recent = (transcribeHistory.get(actorId) ?? []).filter((t) => now - t < TRANSCRIBE_WINDOW_MS);
    if (recent.length >= MAX_TRANSCRIPTIONS_PER_HOUR) { transcribeHistory.set(actorId, recent); return false; }
    if (transcribeHistory.size >= 500 && !transcribeHistory.has(actorId)) transcribeHistory.delete(transcribeHistory.keys().next().value!);
    recent.push(now);
    transcribeHistory.set(actorId, recent);
    return true;
  };

  app.post('/api/attachments/extract-video', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await deps.requireWarRoomUser(req, res, true);
    if (!user) return;
    if (inFlightUploads >= MAX_CONCURRENT_VIDEO_JOBS) { res.status(429).json({ error: 'Too many video uploads in progress; retry shortly.' }); return; }
    inFlightUploads += 1;
    const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    try {
      let filename: string, mimeType: string, bytes: Buffer, maxFrames: number | undefined, transcribeAudio = false, dataClass: DataClass | undefined;
      if (ct === 'application/json') {
        if (!(await runParser(videoJsonParser, req, res))) return;
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        filename = typeof body.filename === 'string' ? body.filename.trim() : '';
        mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';
        const rawB64 = typeof body.contentBase64 === 'string' ? body.contentBase64.replace(/\s+/g, '') : '';
        if (!filename || !mimeType || !rawB64 || rawB64.length % 4 !== 0 || !BASE64_RE.test(rawB64)) throw new ProtocolError('INVALID_VIDEO', 'filename, mimeType, and valid contentBase64 are required.');
        if (body.transcribeAudio !== undefined && typeof body.transcribeAudio !== 'boolean') throw new ProtocolError('INVALID_VIDEO', 'transcribeAudio must be a boolean.');
        bytes = Buffer.from(rawB64, 'base64');
        maxFrames = parseMaxFrames(body.maxFrames);
        transcribeAudio = body.transcribeAudio === true;
        dataClass = parseDataClass(body.dataClass);
      } else if (isAllowedVideoMime(ct) || ct === 'application/octet-stream') {
        if (!(await runParser(videoRawParser, req, res))) return;
        if (!Buffer.isBuffer(req.body)) throw new ProtocolError('INVALID_VIDEO', 'Expected raw video binary body.');
        bytes = req.body;
        if (typeof req.query.filename === 'string') filename = req.query.filename.trim() || 'video.mp4';
        else if (typeof req.headers['x-filename'] === 'string') { try { filename = decodeURIComponent(req.headers['x-filename']).trim() || 'video.mp4'; } catch { filename = req.headers['x-filename'].trim() || 'video.mp4'; } }
        else filename = 'video.mp4';
        mimeType = ct === 'application/octet-stream' ? String(req.query.mimeType ?? req.headers['x-mime-type'] ?? '').trim().toLowerCase() : ct;
        maxFrames = parseMaxFrames(req.query.maxFrames);
        transcribeAudio = req.query.transcribeAudio === 'true';
        dataClass = parseDataClass(req.query.dataClass);
      } else {
        res.status(400).json({ error: 'Unsupported Content-Type; send application/json or video/mp4, video/webm, or video/quicktime.' });
        return;
      }
      if (transcribeAudio) {
        if (!user.isAdmin) throw new ProtocolError('VIDEO_TRANSCRIBE_FORBIDDEN', 'Audio transcription is restricted to Hub admins.');
        if (!claimTranscribeQuota(user.actorId)) throw new ProtocolError('VIDEO_BUSY', 'Hourly audio transcription quota reached; retry later.');
      }
      res.json(await extractVideoEvidence({ filename, mimeType, bytes, maxFrames, transcribeAudio, dataClass, openaiApiKey: deps.openaiApiKey, fetchImpl: deps.fetchImpl }));
    } catch (err) {
      res.status(mapVideoErrorStatus(err)).json({ error: err instanceof Error ? err.message : 'Failed to extract video evidence.' });
    } finally {
      inFlightUploads = Math.max(0, inFlightUploads - 1);
    }
  });
}
