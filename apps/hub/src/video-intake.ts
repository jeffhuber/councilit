import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ATTACHMENT_BYTES, ProtocolError, type DataClass } from '@councilit/shared';
import { sanitizeFilename, stripJpegExif } from './attachments.js';

export const ALLOWED_VIDEO_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'] as const;
export type AllowedVideoMime = (typeof ALLOWED_VIDEO_MIMES)[number];
export const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_DURATION_SEC = 300;
export const MAX_VIDEO_KEYFRAMES = 16;
export const MAX_CONCURRENT_VIDEO_JOBS = 2;
export const MAX_VIDEO_OUTPUT_BYTES = 32 * 1024 * 1024;

const ALLOWED_VIDEO_MIME_SET = new Set<string>(ALLOWED_VIDEO_MIMES);
const MOV_BOX_TYPES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free']);
const FFPROBE_TIMEOUT_MS = 15_000, FFMPEG_TIMEOUT_MS = 45_000, WHISPER_TIMEOUT_MS = 35_000;
const MAX_TRANSCRIPT_CHARS = 12_000, SUMMARY_RESERVE_BYTES = 64 * 1024;

export interface VideoProbeResult { durationSec: number; width: number; height: number; hasAudio: boolean; videoStreamIndex?: number }
export interface ExtractedVideoAttachment { filename: string; mimeType: 'image/jpeg' | 'text/plain'; contentBase64: string; sizeBytes: number }
export interface ExtractVideoParams {
  filename: string; mimeType: string; bytes: Buffer; maxFrames?: number;
  transcribeAudio?: boolean; dataClass?: DataClass; openaiApiKey?: string; fetchImpl?: typeof fetch;
}
export interface ExtractVideoResult {
  attachments: ExtractedVideoAttachment[];
  meta: Omit<VideoProbeResult, 'videoStreamIndex'> & { filename: string; frameCount: number; frameTimestampsSec: number[]; transcribed: boolean; transcriptNotice?: string };
}

export const isAllowedVideoMime = (mimeType: string): mimeType is AllowedVideoMime => ALLOWED_VIDEO_MIME_SET.has(mimeType);

export function validateVideoMagicBytes(mimeType: AllowedVideoMime, bytes: Buffer): void {
  if (bytes.length === 0) throw new ProtocolError('INVALID_VIDEO', 'Video upload cannot be empty.');
  if (bytes.length > MAX_VIDEO_UPLOAD_BYTES) throw new ProtocolError('VIDEO_TOO_LARGE', 'Video exceeds the 100 MB upload limit.');
  if (mimeType === 'video/webm') {
    if (bytes.length < 4 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
      throw new ProtocolError('INVALID_VIDEO', 'File bytes do not match video/webm (EBML header required).');
    }
    return;
  }
  if (bytes.length < 12) throw new ProtocolError('INVALID_VIDEO', `File bytes are too short for ${mimeType}.`);
  const boxSize = bytes.readUInt32BE(0);
  const boxType = bytes.subarray(4, 8).toString('ascii');
  const validSize = boxSize === 0 || boxSize === 1 || (boxSize >= 8 && boxSize <= bytes.length);
  if (mimeType === 'video/mp4') {
    if (!validSize || boxType !== 'ftyp') throw new ProtocolError('INVALID_VIDEO', 'File bytes do not match video/mp4 (ISO BMFF ftyp box required).');
    return;
  }
  if (!validSize || !MOV_BOX_TYPES.has(boxType)) throw new ProtocolError('INVALID_VIDEO', 'File bytes do not match video/quicktime (ISO BMFF/MOV box required).');
}

function runCommand(cmd: string, args: string[], timeoutMs: number, maxStdoutBytes = 512 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let outLen = 0, stderr = '', settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(() => reject(new ProtocolError('VIDEO_TIMEOUT', `${cmd} timed out after ${Math.round(timeoutMs / 1000)}s.`))); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (outLen + chunk.length > maxStdoutBytes) { child.kill('SIGKILL'); finish(() => reject(new ProtocolError('INVALID_VIDEO', `${cmd} output exceeded safety limit.`))); return; }
      chunks.push(chunk);
      outLen += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 2048) stderr += chunk.toString('utf8', 0, Math.min(chunk.length, 2048 - stderr.length)); });
    child.on('error', (err) => {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      finish(() => reject(new ProtocolError(missing ? 'VIDEO_TOOL_UNAVAILABLE' : 'INVALID_VIDEO', missing ? `${cmd} is not installed on this Hub.` : `Failed to invoke ${cmd}.`)));
    });
    child.on('close', (code) => {
      if (code !== 0) finish(() => reject(new ProtocolError('INVALID_VIDEO', `${cmd} failed${stderr.trim() ? `: ${stderr.trim().slice(0, 160)}` : '.'}`)));
      else finish(() => resolve(Buffer.concat(chunks)));
    });
  });
}

export async function probeVideo(filePath: string, containerFormat?: 'mov' | 'matroska'): Promise<VideoProbeResult> {
  const fmtArgs = containerFormat ? ['-f', containerFormat] : [];
  const stdout = await runCommand('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', ...fmtArgs, '-print_format', 'json', '-show_format', '-show_streams', filePath], FFPROBE_TIMEOUT_MS);
  let parsed: { format?: { duration?: unknown }; streams?: Array<{ index?: unknown; codec_type?: unknown; width?: unknown; height?: unknown; duration?: unknown }> };
  try { parsed = JSON.parse(stdout.toString('utf8')) as typeof parsed; } catch { throw new ProtocolError('INVALID_VIDEO', 'Could not parse ffprobe metadata.'); }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video' && Number(s.width) > 0 && Number(s.height) > 0);
  if (!videoStream) throw new ProtocolError('INVALID_VIDEO', 'Uploaded file does not contain a valid video stream.');
  const formatDur = Number(parsed.format?.duration);
  const durationSec = Number.isFinite(formatDur) && formatDur > 0 ? formatDur : Number(videoStream.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new ProtocolError('INVALID_VIDEO', 'Could not determine a valid video duration.');
  if (durationSec > MAX_VIDEO_DURATION_SEC) throw new ProtocolError('VIDEO_TOO_LONG', `Video duration (${Math.round(durationSec)}s) exceeds the ${MAX_VIDEO_DURATION_SEC}s limit.`);
  const rawIdx = Number(videoStream.index);
  return { durationSec, width: Math.round(Number(videoStream.width)), height: Math.round(Number(videoStream.height)), hasAudio: streams.some((s) => s.codec_type === 'audio'), videoStreamIndex: Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : 0 };
}

async function transcribeVideoAudio(inputPath: string, containerFormat: 'mov' | 'matroska', tempDir: string, openaiApiKey: string, fetchImpl: typeof fetch): Promise<string | null> {
  const audioPath = join(tempDir, 'audio.mp3');
  await runCommand('ffmpeg', ['-nostdin', '-y', '-protocol_whitelist', 'file', '-f', containerFormat, '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-t', String(MAX_VIDEO_DURATION_SEC), audioPath], FFMPEG_TIMEOUT_MS);
  if (!existsSync(audioPath)) throw new Error('Audio track extraction produced no output.');
  const audioBytes = readFileSync(audioPath);
  if (audioBytes.length === 0 || audioBytes.length > MAX_VIDEO_UPLOAD_BYTES) throw new Error('Extracted audio size out of bounds.');
  const form = new FormData();
  form.append('file', new Blob([audioBytes], { type: 'audio/mpeg' }), 'audio.mp3');
  form.append('model', 'whisper-1');
  const res = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${openaiApiKey}` }, body: form, signal: AbortSignal.timeout(WHISPER_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Whisper HTTP ${res.status}`);
  const json = (await res.json()) as { text?: unknown };
  const text = typeof json?.text === 'string' ? json.text.replace(/\u0000/g, '').trim() : '';
  return text ? text.slice(0, MAX_TRANSCRIPT_CHARS) : null;
}

let activeVideoJobs = 0;

export async function extractVideoEvidence(params: ExtractVideoParams): Promise<ExtractVideoResult> {
  const mimeType = params.mimeType.trim().toLowerCase();
  if (!isAllowedVideoMime(mimeType)) throw new ProtocolError('INVALID_VIDEO', `Unsupported video MIME type '${params.mimeType}'.`);
  validateVideoMagicBytes(mimeType, params.bytes);
  const requestedFrames = params.maxFrames === undefined ? 4 : Math.floor(params.maxFrames);
  if (!Number.isFinite(requestedFrames) || requestedFrames < 1) throw new ProtocolError('INVALID_VIDEO', 'maxFrames must be a positive integer.');
  const targetFrames = Math.min(requestedFrames, MAX_VIDEO_KEYFRAMES);
  if (activeVideoJobs >= MAX_CONCURRENT_VIDEO_JOBS) throw new ProtocolError('VIDEO_BUSY', 'Too many video extractions in progress; retry shortly.');

  activeVideoJobs += 1;
  let tempDir: string | null = null;
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'councilit-video-'));
    const ext = mimeType === 'video/webm' ? 'webm' : mimeType === 'video/quicktime' ? 'mov' : 'mp4';
    const containerFormat: 'mov' | 'matroska' = mimeType === 'video/webm' ? 'matroska' : 'mov';
    const inputPath = join(tempDir, `input.${ext}`);
    writeFileSync(inputPath, params.bytes);

    const probe = await probeVideo(inputPath, containerFormat);
    const streamMap = `0:${probe.videoStreamIndex ?? 0}`;
    const safeFilename = sanitizeFilename(params.filename || `video.${ext}`);
    const baseName = (safeFilename.replace(/\.[^.]+$/, '') || 'video').slice(0, 80);
    const timestamps = [...new Set(Array.from({ length: targetFrames }, (_, i) =>
      Number(Math.min(Math.max(0, (probe.durationSec * (i + 0.5)) / targetFrames), Math.max(0, probe.durationSec - 0.05)).toFixed(2)),
    ))];

    const frames: ExtractedVideoAttachment[] = [];
    const extractedTimestamps: number[] = [];
    let totalFrameBytes = 0;
    for (let i = 0; i < timestamps.length; i += 1) {
      const ts = timestamps[i];
      const outPath = join(tempDir, `frame-${i + 1}.jpg`);
      try {
        await runCommand('ffmpeg', ['-nostdin', '-y', '-protocol_whitelist', 'file', '-ss', String(ts), '-f', containerFormat, '-i', inputPath, '-map', streamMap, '-frames:v', '1', '-vf', "scale='min(1024,iw)':-2", '-q:v', '4', outPath], FFMPEG_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof ProtocolError && (err.code === 'VIDEO_TOOL_UNAVAILABLE' || err.code === 'VIDEO_TIMEOUT')) throw err;
        continue;
      }
      if (!existsSync(outPath)) continue;
      const rawJpeg = readFileSync(outPath);
      if (rawJpeg.length === 0) continue;
      const cleanJpeg = stripJpegExif(rawJpeg).buffer;
      if (cleanJpeg.length > MAX_ATTACHMENT_BYTES) continue;
      if (totalFrameBytes + cleanJpeg.length > MAX_VIDEO_OUTPUT_BYTES - SUMMARY_RESERVE_BYTES) break;
      totalFrameBytes += cleanJpeg.length;
      extractedTimestamps.push(ts);
      frames.push({ filename: `${baseName}-frame-${frames.length + 1}.jpg`, mimeType: 'image/jpeg', contentBase64: cleanJpeg.toString('base64'), sizeBytes: cleanJpeg.length });
    }
    if (frames.length === 0) throw new ProtocolError('INVALID_VIDEO', 'Could not extract any keyframes from the uploaded video.');

    let transcript: string | null = null;
    let transcriptNotice: string | undefined;
    const apiKey = params.openaiApiKey?.trim();
    if (params.transcribeAudio === true) {
      if (!params.dataClass || params.dataClass === 'confidential') transcriptNotice = 'Audio transcription disabled for confidential or unclassified councils.';
      else if (!probe.hasAudio) transcriptNotice = 'Video has no audio track.';
      else if (!apiKey) transcriptNotice = 'Audio transcription unavailable (OpenAI API key not configured).';
      else {
        try {
          transcript = await transcribeVideoAudio(inputPath, containerFormat, tempDir, apiKey, params.fetchImpl ?? fetch);
          if (!transcript) transcriptNotice = 'Audio transcription returned no speech.';
        } catch { transcriptNotice = 'Audio transcription failed; keyframes extracted without transcript.'; }
      }
    }

    let summaryText = [
      'Video Evidence Summary', `Filename: ${safeFilename}`, `Duration: ${probe.durationSec.toFixed(1)}s`,
      `Resolution: ${probe.width}x${probe.height}`, `Audio Track: ${probe.hasAudio ? 'yes' : 'no'}`,
      `Keyframes Extracted: ${frames.length} (${extractedTimestamps.map((t) => `${t}s`).join(', ')})`,
      ...(transcript ? ['', 'Transcript:', transcript] : transcriptNotice ? ['', `Transcript: ${transcriptNotice}`] : []),
    ].join('\n');
    const maxSummaryBytes = Math.min(MAX_ATTACHMENT_BYTES, MAX_VIDEO_OUTPUT_BYTES - totalFrameBytes);
    while (Buffer.byteLength(summaryText, 'utf8') > maxSummaryBytes && summaryText.length > 0) summaryText = summaryText.slice(0, Math.floor(summaryText.length * 0.9));
    const summaryBuf = Buffer.from(summaryText, 'utf8');
    const summaryAttachment: ExtractedVideoAttachment = { filename: `${baseName}-video-summary.txt`, mimeType: 'text/plain', contentBase64: summaryBuf.toString('base64'), sizeBytes: summaryBuf.length };

    return {
      attachments: [summaryAttachment, ...frames],
      meta: { filename: safeFilename, durationSec: probe.durationSec, width: probe.width, height: probe.height, hasAudio: probe.hasAudio, frameCount: frames.length, frameTimestampsSec: extractedTimestamps, transcribed: Boolean(transcript), ...(transcriptNotice ? { transcriptNotice } : {}) },
    };
  } finally {
    if (tempDir) { try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    activeVideoJobs = Math.max(0, activeVideoJobs - 1);
  }
}
