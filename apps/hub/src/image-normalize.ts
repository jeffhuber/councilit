import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_NORMALIZED_ATTACHMENT_BYTES,
  ProtocolError,
  type VisionImageMime,
} from '@councilit/shared';
import { stripJpegExif } from './attachments.js';

const IMAGE_NORMALIZE_THRESHOLD_BYTES = Math.round(3.5 * 1024 * 1024);
const IMAGE_NORMALIZE_MAX_DIM_PX = 3200;
const IMAGE_NORMALIZE_MAX_PIXELS = 40_000_000;
const IMAGE_NORMALIZE_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_IMAGE_NORMALIZES = 4;
let activeImageNormalizes = 0;

function isAnimatedImage(buf: Buffer, mimeType: VisionImageMime): boolean {
  // Never collapse animated PNG (acTL) or animated WebP (ANIM) to a single still frame.
  if (mimeType === 'image/png') return buf.includes(Buffer.from('acTL', 'ascii'));
  if (mimeType === 'image/webp') return buf.includes(Buffer.from('ANIM', 'ascii'));
  return false;
}

function readVisionImageDimensions(buf: Buffer, mimeType: VisionImageMime): { width: number; height: number } | null {
  if (mimeType === 'image/png' && buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (mimeType === 'image/jpeg' && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) break;
      while (i < buf.length && buf[i] === 0xff) i += 1;
      if (i >= buf.length) break;
      const marker = buf[i]!;
      i += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
      }
      i += segLen;
    }
  }
  if (mimeType === 'image/webp' && buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      return {
        width: 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)),
        height: 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)),
      };
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const b0 = buf[21]!, b1 = buf[22]!, b2 = buf[23]!, b3 = buf[24]!;
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      };
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
  }
  return null;
}

export async function fitVisionImageMaxDim(
  buf: Buffer,
  mimeType: VisionImageMime,
  maxDimPx: number,
): Promise<{ buffer: Buffer; mimeType: VisionImageMime; resized: boolean; fitsWithinMaxDim: boolean }> {
  const dims = readVisionImageDimensions(buf, mimeType);
  if (dims && dims.width <= maxDimPx && dims.height <= maxDimPx) {
    return { buffer: buf, mimeType, resized: false, fitsWithinMaxDim: true };
  }
  const res = await normalizeVisionImage(buf, mimeType, { maxDimPx, thresholdBytes: 0, forceAcceptSmallerDim: true });
  const postDims = readVisionImageDimensions(res.buffer, res.mimeType);
  const fitsWithinMaxDim = Boolean(postDims && postDims.width <= maxDimPx && postDims.height <= maxDimPx);
  return { buffer: res.buffer, mimeType: res.mimeType, resized: res.normalized, fitsWithinMaxDim };
}

export async function normalizeVisionImage(
  buf: Buffer,
  mimeType: VisionImageMime,
  opts?: { maxDimPx?: number; thresholdBytes?: number; forceAcceptSmallerDim?: boolean },
): Promise<{ buffer: Buffer; mimeType: VisionImageMime; normalized: boolean }> {
  const threshold = opts?.thresholdBytes ?? IMAGE_NORMALIZE_THRESHOLD_BYTES;
  const maxDim = opts?.maxDimPx ?? IMAGE_NORMALIZE_MAX_DIM_PX;
  if (buf.length <= threshold || isAnimatedImage(buf, mimeType)) return { buffer: buf, mimeType, normalized: false };
  if (activeImageNormalizes >= MAX_CONCURRENT_IMAGE_NORMALIZES) {
    if (buf.length > MAX_NORMALIZED_ATTACHMENT_BYTES) {
      throw new ProtocolError('IMAGE_NORMALIZE_BUSY', 'Image normalizer is busy; retry shortly.');
    }
    return { buffer: buf, mimeType, normalized: false };
  }
  activeImageNormalizes += 1;
  let tmpDir: string | null = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'councilit-img-'));
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const inputPath = join(tmpDir, `in.${ext}`);
    const outputPath = join(tmpDir, 'out.jpg');
    writeFileSync(inputPath, buf, { mode: 0o600 });

    const ok = await new Promise<boolean>((resolve) => {
      // Composite transparent PNG/WebP onto white so wiring diagrams stay legible in JPEG.
      const vf = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease,format=rgba,split[fg][bg];[bg]drawbox=c=white@1:t=fill[w];[w][fg]overlay=shortest=1,format=yuvj420p`;
      const child = spawn(
        'ffmpeg',
        ['-nostdin', '-v', 'error', '-y', '-max_pixels', String(IMAGE_NORMALIZE_MAX_PIXELS), '-i', inputPath, '-vf', vf, '-frames:v', '1', '-q:v', '4', outputPath],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      let settled = false;
      let killGrace: ReturnType<typeof setTimeout> | undefined;
      const done = (v: boolean) => { if (!settled) { settled = true; clearTimeout(timer); if (killGrace) clearTimeout(killGrace); resolve(v); } };
      const timer = setTimeout(() => { child.kill('SIGKILL'); killGrace = setTimeout(() => done(false), 1_000); killGrace.unref?.(); }, IMAGE_NORMALIZE_TIMEOUT_MS);
      child.on('error', () => done(false));
      child.on('close', (code) => done(code === 0));
    });

    if (!ok) return { buffer: buf, mimeType, normalized: false };
    const st = lstatSync(outputPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_NORMALIZED_ATTACHMENT_BYTES) return { buffer: buf, mimeType, normalized: false };
    const { buffer: stripped } = stripJpegExif(readFileSync(outputPath));
    if (stripped.length <= MAX_NORMALIZED_ATTACHMENT_BYTES && (opts?.forceAcceptSmallerDim || stripped.length < buf.length || buf.length > MAX_NORMALIZED_ATTACHMENT_BYTES)) {
      return { buffer: stripped, mimeType: 'image/jpeg', normalized: true };
    }
    return { buffer: buf, mimeType, normalized: false };
  } catch {
    return { buffer: buf, mimeType, normalized: false };
  } finally {
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    activeImageNormalizes = Math.max(0, activeImageNormalizes - 1);
  }
}

export interface ContactSheetInput {
  id: string;
  filename: string;
  mimeType: VisionImageMime;
  bytes: Buffer;
}

export async function buildVisionContactSheet(
  inputs: ContactSheetInput[],
  sheetIndex: number,
): Promise<{ buffer: Buffer; mimeType: 'image/jpeg'; filename: string; coveredIds: string[] } | null> {
  if (inputs.length === 0 || inputs.length > 4) return null;
  const staticInputs = inputs.filter((item) => !isAnimatedImage(item.bytes, item.mimeType));
  if (staticInputs.length === 0) return null;
  if (activeImageNormalizes >= MAX_CONCURRENT_IMAGE_NORMALIZES) return null;
  activeImageNormalizes += 1;
  let tmpDir: string | null = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'councilit-sheet-'));
    const inPaths: string[] = [];
    for (let i = 0; i < staticInputs.length; i += 1) {
      const item = staticInputs[i]!;
      const ext = item.mimeType === 'image/png' ? 'png' : item.mimeType === 'image/webp' ? 'webp' : 'jpg';
      const p = join(tmpDir, `tile-${i}.${ext}`);
      writeFileSync(p, item.bytes, { mode: 0o600 });
      inPaths.push(p);
    }
    const outPath = join(tmpDir, 'sheet.jpg');
    const cols = staticInputs.length === 1 ? 1 : 2;
    const rows = staticInputs.length <= 2 ? 1 : 2;
    const args: string[] = ['-nostdin', '-v', 'error', '-y'];
    for (const p of inPaths) {
      args.push('-max_pixels', String(IMAGE_NORMALIZE_MAX_PIXELS), '-i', p);
    }
    const tileW = 760;
    const tileH = 570;
    const scaledLabels: string[] = [];
    const filterParts: string[] = [];
    for (let i = 0; i < inPaths.length; i += 1) {
      filterParts.push(
        `[${i}:v]scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,format=rgba,split[fg${i}][bg${i}];[bg${i}]drawbox=c=white@1:t=fill[w${i}];[w${i}][fg${i}]overlay=shortest=1,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=white,format=yuvj420p[s${i}]`,
      );
      scaledLabels.push(`[s${i}]`);
    }
    const layout =
      staticInputs.length === 1
        ? `${scaledLabels[0]}copy[out]`
        : `${scaledLabels.join('')}xstack=inputs=${staticInputs.length}:layout=${
            Array.from({ length: staticInputs.length }, (_, i) => `${(i % cols) * tileW}_${Math.floor(i / cols) * tileH}`).join('|')
          }:fill=white[out]`;
    const filterComplex = `${filterParts.join(';')};${layout}`;
    args.push('-filter_complex', filterComplex, '-map', '[out]', '-frames:v', '1', '-q:v', '5', outPath);

    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'ignore'] });
      let settled = false;
      let killGrace: ReturnType<typeof setTimeout> | undefined;
      const done = (v: boolean) => { if (!settled) { settled = true; clearTimeout(timer); if (killGrace) clearTimeout(killGrace); resolve(v); } };
      const timer = setTimeout(() => { child.kill('SIGKILL'); killGrace = setTimeout(() => done(false), 1_000); killGrace.unref?.(); }, 15_000);
      child.on('error', () => done(false));
      child.on('close', (code) => done(code === 0));
    });
    if (!ok) return null;
    const st = lstatSync(outPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_NORMALIZED_ATTACHMENT_BYTES) return null;
    const { buffer: stripped } = stripJpegExif(readFileSync(outPath));
    if (stripped.length > MAX_NORMALIZED_ATTACHMENT_BYTES) return null;
    return {
      buffer: stripped,
      mimeType: 'image/jpeg',
      filename: `evidence-contact-sheet-${sheetIndex}.jpg`,
      coveredIds: staticInputs.map((i) => i.id),
    };
  } catch {
    return null;
  } finally {
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    activeImageNormalizes = Math.max(0, activeImageNormalizes - 1);
  }
}
