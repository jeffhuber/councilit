import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHubApp, type HubInstance } from '../src/server.js';
import { extractVideoEvidence, validateVideoMagicBytes } from '../src/video-intake.js';

const hasFfmpegTools = (): boolean => spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function generateTestMp4(withAudio = false): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'councilit-video-test-'));
  try {
    const outPath = join(dir, 'sample.mp4');
    const args = withAudio
      ? ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '32k', outPath]
      : ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outPath];
    const res = spawnSync('ffmpeg', args, { stdio: 'pipe' });
    if (res.status !== 0) throw new Error(`ffmpeg failed: ${res.stderr?.toString('utf8')}`);
    return readFileSync(outPath);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('Video Intake (ffprobe + ffmpeg Keyframes & Optional Transcript)', () => {
  const ffmpegAvailable = hasFfmpegTools();
  let hub: HubInstance | null = null;
  const silentMp4 = ffmpegAvailable ? generateTestMp4(false) : Buffer.alloc(0);
  const audioMp4 = ffmpegAvailable ? generateTestMp4(true) : Buffer.alloc(0);

  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });
  afterAll(() => { vi.restoreAllMocks(); });

  it('rejects bogus files failing magic-byte validation across MP4, MOV, and WebM', () => {
    expect(() => validateVideoMagicBytes('video/mp4', Buffer.from('NOT_AN_MP4_FILE_AT_ALL'))).toThrow(/ftyp/);
    expect(() => validateVideoMagicBytes('video/quicktime', Buffer.from('NOT_A_MOV_CONTAINER'))).toThrow(/MOV/);
    expect(() => validateVideoMagicBytes('video/webm', Buffer.from('NOT_WEBM_BYTES'))).toThrow(/EBML/);
    expect(() => validateVideoMagicBytes('video/mp4', Buffer.alloc(0))).toThrow(/empty/);
    expect(() => validateVideoMagicBytes('video/webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]))).not.toThrow();
  });

  it.skipIf(!ffmpegAvailable)('extracts EXIF-stripped JPEG keyframes and summary from a real 2s MP4', async () => {
    const res = await extractVideoEvidence({ filename: '../Demo Clip 1.mp4', mimeType: 'video/mp4', bytes: silentMp4, maxFrames: 3, transcribeAudio: false, dataClass: 'personal_nonsensitive' });
    expect([res.meta.width, res.meta.height, res.meta.frameCount, res.meta.transcribed]).toEqual([320, 240, 3, false]);
    expect(res.meta.durationSec).toBeGreaterThanOrEqual(1.8);
    expect(res.attachments).toHaveLength(4);
    expect(res.attachments[0].filename).toBe('Demo Clip 1-video-summary.txt');
    const summaryText = Buffer.from(res.attachments[0].contentBase64, 'base64').toString('utf8');
    expect(summaryText).toContain('320x240');
    expect(summaryText).toContain('Keyframes Extracted: 3');
    for (const frame of res.attachments.slice(1)) {
      const buf = Buffer.from(frame.contentBase64, 'base64');
      expect([frame.mimeType, buf[0], buf[1]]).toEqual(['image/jpeg', 0xff, 0xd8]);
      expect(buf.includes(Buffer.from([0xff, 0xe1])) || buf.includes(Buffer.from([0xff, 0xfe]))).toBe(false);
    }
  });

  it.skipIf(!ffmpegAvailable)('blocks transcription on confidential/omitted dataClass, reports HTTP errors, and invokes Whisper when opted in', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ text: 'Hello council transcript.' }), { status: 200 }));
    for (const dc of ['confidential', undefined] as const) {
      const blocked = await extractVideoEvidence({ filename: 'secret.mp4', mimeType: 'video/mp4', bytes: audioMp4, maxFrames: 2, transcribeAudio: true, dataClass: dc, openaiApiKey: 'sk-test', fetchImpl: fetchSpy as unknown as typeof fetch });
      expect([blocked.meta.transcribed, /confidential/i.test(blocked.meta.transcriptNotice ?? '')]).toEqual([false, true]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    const failRes = await extractVideoEvidence({ filename: 'err.mp4', mimeType: 'video/mp4', bytes: audioMp4, maxFrames: 1, transcribeAudio: true, dataClass: 'personal_nonsensitive', openaiApiKey: 'sk-test', fetchImpl: (async () => new Response('err', { status: 502 })) as unknown as typeof fetch });
    expect(failRes.meta.transcriptNotice).toMatch(/failed/i);
    const ok = await extractVideoEvidence({ filename: 'meeting.mp4', mimeType: 'video/mp4', bytes: audioMp4, maxFrames: 2, transcribeAudio: true, dataClass: 'personal_nonsensitive', openaiApiKey: 'sk-test', fetchImpl: fetchSpy as unknown as typeof fetch });
    expect([fetchSpy.mock.calls.length, ok.meta.transcribed]).toEqual([1, true]);
    expect(Buffer.from(ok.attachments[0].contentBase64, 'base64').toString('utf8')).toContain('Hello council transcript.');
  });

  it.skipIf(!ffmpegAvailable)('serves POST /api/attachments/extract-video with 401/403/400 validation and JSON + binary 200 extraction', async () => {
    hub = createHubApp({ publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret', googleAuth: { sessionSecret: 'test-sec', userWorkspaces: { 'angel@example.com': { workspaces: ['angel', 'family'], finalizeWorkspaces: ['angel'] } } } });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    expect((await fetch(`${base}/api/attachments/extract-video`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'x.mp4', mimeType: 'video/mp4', contentBase64: silentMp4.toString('base64') }) })).status).toBe(401);
    expect((await fetch(`${base}/api/attachments/extract-video`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' }, body: JSON.stringify({ filename: 'fake.mp4', mimeType: 'video/mp4', contentBase64: Buffer.from('NOT_MP4_DATA_12345').toString('base64') }) })).status).toBe(400);

    await hub.store.saveUserSession({ id: 'sess-angel', email: 'angel@example.com', name: 'Angel', picture: null, allowedWorkspaces: ['angel'], isAdmin: false, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString() });
    const sig = createHmac('sha256', 'test-sec').update('sess-angel').digest('base64url');
    const nonAdminTranscribe = await fetch(`${base}/api/attachments/extract-video`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: `ci_session=sess-angel.${sig}` }, body: JSON.stringify({ filename: 'a.mp4', mimeType: 'video/mp4', contentBase64: audioMp4.toString('base64'), transcribeAudio: true, dataClass: 'personal_nonsensitive' }) });
    expect(nonAdminTranscribe.status).toBe(403);

    const jsonRes = await fetch(`${base}/api/attachments/extract-video`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' }, body: JSON.stringify({ filename: 'walkthrough.mp4', mimeType: 'video/mp4', contentBase64: silentMp4.toString('base64'), maxFrames: 2, transcribeAudio: false }) });
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as { attachments: unknown[]; meta: { frameCount: number } };
    expect([jsonBody.meta.frameCount, jsonBody.attachments.length]).toEqual([2, 3]);

    const binRes = await fetch(`${base}/api/attachments/extract-video?filename=100%25clip.mp4&maxFrames=2&dataClass=personal_nonsensitive`, { method: 'POST', headers: { 'Content-Type': 'video/mp4', Authorization: 'Bearer owner-secret' }, body: new Uint8Array(silentMp4) });
    expect(binRes.status).toBe(200);
    const binBody = (await binRes.json()) as { attachments: Array<{ filename: string }>; meta: { frameCount: number } };
    expect([binBody.meta.frameCount, binBody.attachments.length, binBody.attachments[0].filename]).toEqual([2, 3, '100%clip-video-summary.txt']);
  });
});
