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

export async function normalizeVisionImage(
  buf: Buffer,
  mimeType: VisionImageMime,
  opts?: { maxDimPx?: number; thresholdBytes?: number },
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
    if (stripped.length <= MAX_NORMALIZED_ATTACHMENT_BYTES && (stripped.length < buf.length || buf.length > MAX_NORMALIZED_ATTACHMENT_BYTES)) {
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
