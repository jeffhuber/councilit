import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  AttachmentUploadInputSchema, MAX_ATTACHMENTS_PER_COUNCIL, MAX_ATTACHMENT_BYTES, MAX_COUNCIL_ATTACHMENTS_BYTES,
  MAX_NORMALIZED_ATTACHMENT_BYTES, ProtocolError,
  TEXT_ATTACHMENT_MIMES, VISION_IMAGE_MIMES,
  type AllowedAttachmentMime, type CouncilAttachment, type DataClass, type EvidenceStatus, type EvidenceTier, type VisionImageMime, type WorkspaceId,
} from '@councilit/shared';
import { normalizeVisionImage } from './image-normalize.js';

export interface StoredAttachmentFile {
  id: string;
  councilId: string;
  workspaceId: WorkspaceId;
  filename: string;
  mimeType: AllowedAttachmentMime;
  sizeBytes: number;
  sha256: string;
  dataBytes: Buffer;
  extractedText?: string;
  exifStripped: boolean;
  createdAt: string;
}

const VISION_SET = new Set<string>(VISION_IMAGE_MIMES);
const TEXT_SET = new Set<string>(TEXT_ATTACHMENT_MIMES);
const PNG_SAFE_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'pHYs', 'bKGD', 'acTL', 'fcTL', 'fdAT']);
export const MAX_EXTRACTED_TEXT_CHARS = 500_000;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const MB = 1024 * 1024;
const formatMb = (bytes: number): string => `${Math.round(bytes / MB)} MB`;

export function isVisionImageMime(mimeType: string): mimeType is VisionImageMime {
  return VISION_SET.has(mimeType);
}

export function sanitizeFilename(raw: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f"';<>|*?`]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  const safe = Array.from(cleaned).slice(0, 120).join('').trim();
  return safe || 'attachment.bin';
}

// Fail-closed JPEG stripper: parses all scans, strips APP1/APP3-APP15/COM anywhere, and truncates at first EOI (dropping trailing MPF/EXIF).
export function stripJpegExif(buf: Buffer): { buffer: Buffer; stripped: boolean } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid JPEG header.');
  const chunks: Buffer[] = [buf.subarray(0, 2)];
  let pos = 2;
  let stripped = false;
  let sawSos = false;
  let sawEoi = false;
  while (pos < buf.length) {
    if (buf[pos] !== 0xff) throw new ProtocolError('INVALID_ATTACHMENT', 'Malformed JPEG marker structure.');
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) throw new ProtocolError('INVALID_ATTACHMENT', 'Truncated JPEG marker.');
    const marker = buf[pos++];
    if (marker === 0x00) throw new ProtocolError('INVALID_ATTACHMENT', 'Unexpected stuffed byte outside JPEG scan.');
    if (marker === 0xd9) {
      chunks.push(Buffer.from([0xff, 0xd9]));
      if (pos < buf.length) stripped = true;
      sawEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(Buffer.from([0xff, marker]));
      continue;
    }
    if (pos + 2 > buf.length) throw new ProtocolError('INVALID_ATTACHMENT', 'Truncated JPEG segment length.');
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid JPEG segment length.');
    if (marker === 0xda) {
      sawSos = true;
      let scanPos = pos + segLen;
      while (scanPos < buf.length) {
        if (buf[scanPos] !== 0xff) { scanPos += 1; continue; }
        let next = scanPos + 1;
        while (next < buf.length && buf[next] === 0xff) next += 1;
        if (next >= buf.length) throw new ProtocolError('INVALID_ATTACHMENT', 'Truncated JPEG entropy scan.');
        const m = buf[next];
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) { scanPos = next + 1; continue; }
        break;
      }
      chunks.push(Buffer.from([0xff, 0xda]), buf.subarray(pos, scanPos));
      pos = scanPos;
      continue;
    }
    if (marker === 0xe1 || (marker >= 0xe3 && marker <= 0xef) || marker === 0xfe) stripped = true;
    else chunks.push(Buffer.from([0xff, marker]), buf.subarray(pos, pos + segLen));
    pos += segLen;
  }
  if (!sawSos || !sawEoi) throw new ProtocolError('INVALID_ATTACHMENT', 'JPEG image missing scan or EOI marker.');
  return { buffer: stripped ? Buffer.concat(chunks) : buf, stripped };
}

// Fail-closed PNG stripper: keeps only critical & safe display chunks, drops eXIf/tEXt/iTXt/zTXt/tIME and trailing bytes after IEND.
export function stripPngMetadata(buf: Buffer): { buffer: Buffer; stripped: boolean } {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 20 || !sig.every((b, i) => buf[i] === b)) throw new ProtocolError('INVALID_ATTACHMENT', 'File bytes do not match image/png.');
  const chunks: Buffer[] = [buf.subarray(0, 8)];
  let pos = 8;
  let stripped = false;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (pos < buf.length) {
    if (pos + 12 > buf.length) throw new ProtocolError('INVALID_ATTACHMENT', 'Truncated PNG chunk.');
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const total = 12 + len;
    if (pos + total > buf.length) throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid PNG chunk length.');
    if (type === 'IHDR') sawIhdr = true;
    if (type === 'IDAT') sawIdat = true;
    if (PNG_SAFE_CHUNKS.has(type)) chunks.push(buf.subarray(pos, pos + total));
    else stripped = true;
    pos += total;
    if (type === 'IEND') {
      if (pos < buf.length) stripped = true;
      sawIend = true;
      break;
    }
  }
  if (!sawIhdr || !sawIdat || !sawIend) throw new ProtocolError('INVALID_ATTACHMENT', 'PNG image missing IHDR, IDAT, or IEND chunk.');
  return { buffer: stripped ? Buffer.concat(chunks) : buf, stripped };
}

// Fail-closed WebP stripper: removes EXIF/XMP RIFF chunks and clears VP8X EXIF/XMP feature bits.
export function stripWebpMetadata(buf: Buffer): { buffer: Buffer; stripped: boolean } {
  if (buf.length < 12 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
    throw new ProtocolError('INVALID_ATTACHMENT', 'File bytes do not match image/webp.');
  }
  const riffEnd = Math.min(buf.length, 8 + buf.readUInt32LE(4));
  if (riffEnd < 12) throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid WebP RIFF length.');
  const bodyChunks: Buffer[] = [];
  let pos = 12;
  let stripped = riffEnd < buf.length;
  while (pos < riffEnd) {
    if (pos + 8 > riffEnd) throw new ProtocolError('INVALID_ATTACHMENT', 'Truncated WebP chunk.');
    const fourcc = buf.subarray(pos, pos + 4).toString('ascii');
    const size = buf.readUInt32LE(pos + 4);
    const padded = 8 + size + (size % 2);
    if (pos + 8 + size > riffEnd) throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid WebP chunk length.');
    if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      stripped = true;
    } else {
      const slice = Buffer.from(buf.subarray(pos, Math.min(riffEnd, pos + padded)));
      if (fourcc === 'VP8X' && slice.length >= 9) {
        if ((slice[8] & 0x0c) !== 0) stripped = true;
        slice[8] &= ~0x0c;
      }
      bodyChunks.push(slice);
    }
    pos += padded;
  }
  if (!stripped) return { buffer: buf, stripped: false };
  const body = Buffer.concat(bodyChunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'ascii');
  return { buffer: Buffer.concat([header, body]), stripped: true };
}

let activePdfExtracts = 0;
const MAX_CONCURRENT_PDF_EXTRACTS = 4;

export function formatPdfPagesWithMarkers(rawText: string): { text: string; pageCount: number } {
  const cleaned = rawText.replace(/\u0000/g, '');
  const rawPages = cleaned.split('\f');
  while (rawPages.length > 1 && rawPages[rawPages.length - 1]!.trim() === '') rawPages.pop();
  const nonEmpty = rawPages.map((p) => p.trim());
  const pageCount = Math.max(1, nonEmpty.length);
  if (pageCount <= 1) return { text: nonEmpty[0] ?? '', pageCount };
  const combined = nonEmpty
    .map((body, idx) => (body ? `[Page ${idx + 1}]\n${body}` : ''))
    .filter(Boolean)
    .join('\n\n');
  return { text: combined, pageCount };
}

export function parsePdfInfoPageCount(stdout: string): number | undefined {
  // Take the last exact `Pages: <N>` line (Poppler prints Info dictionary fields before the real trailing Pages field).
  const matches = [...stdout.matchAll(/^Pages:\s+(\d+)\s*$/gm)];
  const last = matches[matches.length - 1];
  const n = last ? Number.parseInt(last[1]!, 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export async function getPdfPageCount(buf: Buffer): Promise<number | undefined> {
  if (buf.length < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') return undefined;
  if (activePdfExtracts >= MAX_CONCURRENT_PDF_EXTRACTS) return undefined;
  activePdfExtracts += 1;
  try {
    return await new Promise<number | undefined>((resolve) => {
      const child = spawn('pdfinfo', ['-'], { stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      let settled = false;
      const done = (v: number | undefined) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => { child.kill('SIGKILL'); done(undefined); }, 5_000);
      // Keep a bounded rolling tail so oversized PDF Info metadata (Title/Subject) cannot evict Poppler's trailing Pages line.
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
        if (out.length > 32_768) out = out.slice(-16_384);
      });
      child.on('error', () => done(undefined));
      child.on('close', (code) => {
        if (code !== 0) { done(undefined); return; }
        done(parsePdfInfoPageCount(out));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(buf);
    });
  } finally {
    activePdfExtracts = Math.max(0, activePdfExtracts - 1);
  }
}

export function isTruncatedPdfText(extractedText?: string): boolean {
  return /truncated at \d+ (?:chars|pages)\]$/.test(extractedText ?? '');
}

export async function extractPdfTextWithMeta(buf: Buffer): Promise<{ text: string; pageCount: number; truncated: boolean }> {
  if (buf.length < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new ProtocolError('INVALID_ATTACHMENT', 'File bytes do not match application/pdf (%PDF- header required).');
  }
  if (activePdfExtracts >= MAX_CONCURRENT_PDF_EXTRACTS) {
    throw new ProtocolError('PDF_EXTRACT_BUSY', 'Too many PDF extractions in progress; retry shortly.');
  }
  activePdfExtracts += 1;
  try {
    return await new Promise<{ text: string; pageCount: number; truncated: boolean }>((resolve, reject) => {
      const child = spawn('pdftotext', ['-layout', '-', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
      const decoder = new StringDecoder('utf8');
      let text = '';
      let truncated = false;
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done(() => reject(new ProtocolError('INVALID_ATTACHMENT', 'PDF text extraction timed out after 10s.')));
      }, 10_000);
      child.stdout.on('data', (chunk: Buffer) => {
        if (truncated) return;
        text += decoder.write(chunk).replace(/\u0000/g, '');
        if (text.length > MAX_EXTRACTED_TEXT_CHARS) {
          text = text.slice(0, MAX_EXTRACTED_TEXT_CHARS);
          truncated = true;
          child.kill('SIGKILL');
        }
      });
      child.on('error', () => done(() => reject(new ProtocolError('INVALID_ATTACHMENT', 'PDF extractor is unavailable on this Hub.'))));
      child.on('close', (code) => {
        const rawCombined = text + decoder.end().replace(/\u0000/g, '');
        const { text: formatted, pageCount } = formatPdfPagesWithMarkers(rawCombined);
        if (code !== 0 && !truncated) {
          done(() =>
            reject(
              new ProtocolError(
                'INVALID_ATTACHMENT',
                'Could not extract readable text from this PDF (it may be corrupt or encrypted). Attach a valid PDF or screenshot instead.',
              ),
            ),
          );
          return;
        }
        if (!formatted) {
          done(() =>
            reject(
              new ProtocolError(
                'PDF_NO_TEXT',
                'Could not extract readable text from this PDF (it may be scanned/image-only).',
              ),
            ),
          );
          return;
        }
        const bounded = formatted.length > MAX_EXTRACTED_TEXT_CHARS ? formatted.slice(0, MAX_EXTRACTED_TEXT_CHARS) : formatted;
        const wasTruncated = truncated || formatted.length > MAX_EXTRACTED_TEXT_CHARS;
        const out = wasTruncated ? `${bounded}\n\n[truncated at ${MAX_EXTRACTED_TEXT_CHARS} chars]` : bounded;
        done(() => resolve({ text: out, pageCount, truncated: wasTruncated }));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(buf);
    });
  } finally {
    activePdfExtracts = Math.max(0, activePdfExtracts - 1);
  }
}

export async function extractPdfText(buf: Buffer): Promise<string> {
  return (await extractPdfTextWithMeta(buf)).text;
}

const DEFAULT_SCANNED_PDF_MAX_PAGES = 12;
const MAX_SCANNED_PDF_MAX_PAGES = 20;
const DEFAULT_SCANNED_PDF_DPI = 150;
const MAX_SCANNED_PDF_DIM_PX = 1600;
const SCANNED_PDF_TIMEOUT_MS = 20_000;

export async function renderScannedPdfPagesWithMeta(
  buf: Buffer,
  opts?: { maxPages?: number; dpi?: number },
): Promise<{ pages: Buffer[]; truncated: boolean }> {
  if (buf.length < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new ProtocolError('INVALID_ATTACHMENT', 'File bytes do not match application/pdf (%PDF- header required).');
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new ProtocolError('ATTACHMENT_TOO_LARGE', `PDF exceeds the ${formatMb(MAX_ATTACHMENT_BYTES)} per-file limit.`);
  }
  const maxPages = opts?.maxPages ?? DEFAULT_SCANNED_PDF_MAX_PAGES;
  const dpi = opts?.dpi ?? DEFAULT_SCANNED_PDF_DPI;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_SCANNED_PDF_MAX_PAGES) {
    throw new ProtocolError('INVALID_ATTACHMENT', `Scanned PDF maxPages must be an integer between 1 and ${MAX_SCANNED_PDF_MAX_PAGES}.`);
  }
  if (!Number.isInteger(dpi) || dpi < 72 || dpi > 300) {
    throw new ProtocolError('INVALID_ATTACHMENT', 'Scanned PDF dpi must be an integer between 72 and 300.');
  }
  if (activePdfExtracts >= MAX_CONCURRENT_PDF_EXTRACTS) {
    throw new ProtocolError('PDF_EXTRACT_BUSY', 'Too many PDF extractions in progress; retry shortly.');
  }
  activePdfExtracts += 1;
  let tmpDir: string | null = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'councilit-pdf-'));
    const inputPath = join(tmpDir, 'input.pdf');
    const outPrefix = join(tmpDir, 'page');
    writeFileSync(inputPath, buf, { mode: 0o600 });

    // Render maxPages + 1 to detect honestly when a scanned PDF exceeds the page cap.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'pdftoppm',
        ['-jpeg', '-r', String(dpi), '-scale-to', String(MAX_SCANNED_PDF_DIM_PX), '-f', '1', '-l', String(maxPages + 1), inputPath, outPrefix],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      let settled = false;
      let timedOut = false;
      let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killGraceTimer) clearTimeout(killGraceTimer);
        fn();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
        killGraceTimer = setTimeout(
          () => done(() => reject(new ProtocolError('INVALID_ATTACHMENT', 'Scanned PDF page rendering timed out after 20s.'))),
          1_000,
        );
        killGraceTimer.unref?.();
      }, SCANNED_PDF_TIMEOUT_MS);
      child.on('error', () =>
        done(() => reject(new ProtocolError('INVALID_ATTACHMENT', 'Scanned PDF renderer (pdftoppm) is unavailable on this Hub.'))),
      );
      child.on('close', (code) => {
        if (timedOut) { done(() => reject(new ProtocolError('INVALID_ATTACHMENT', 'Scanned PDF page rendering timed out after 20s.'))); return; }
        if (code !== 0) { done(() => reject(new ProtocolError('INVALID_ATTACHMENT', 'Could not render scanned PDF pages.'))); return; }
        done(() => resolve());
      });
    });

    const allRendered = readdirSync(tmpDir)
      .filter((name) => /^page-\d+\.jpg$/.test(name))
      .sort((a, b) => Number.parseInt(a.slice(5), 10) - Number.parseInt(b.slice(5), 10));
    const truncated = allRendered.length > maxPages;
    const pageFiles = allRendered.slice(0, maxPages);
    if (pageFiles.length === 0) {
      throw new ProtocolError('INVALID_ATTACHMENT', 'Scanned PDF rendering produced no valid page images.');
    }

    const pages: Buffer[] = [];
    for (const fileName of pageFiles) {
      const fullPath = join(tmpDir, fileName);
      const st = lstatSync(fullPath);
      if (!st.isFile() || st.size === 0) throw new ProtocolError('INVALID_ATTACHMENT', 'Rendered scanned PDF page is invalid or empty.');
      if (st.size > MAX_NORMALIZED_ATTACHMENT_BYTES) {
        throw new ProtocolError('ATTACHMENT_TOO_LARGE', `Rendered scanned PDF page exceeds the ${formatMb(MAX_NORMALIZED_ATTACHMENT_BYTES)} per-file limit.`);
      }
      const { buffer: stripped } = stripJpegExif(readFileSync(fullPath));
      if (stripped.length > MAX_NORMALIZED_ATTACHMENT_BYTES) {
        throw new ProtocolError('ATTACHMENT_TOO_LARGE', `Rendered scanned PDF page exceeds the ${formatMb(MAX_NORMALIZED_ATTACHMENT_BYTES)} per-file limit.`);
      }
      pages.push(stripped);
    }
    return { pages, truncated };
  } finally {
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    activePdfExtracts = Math.max(0, activePdfExtracts - 1);
  }
}

export async function renderScannedPdfPages(
  buf: Buffer,
  opts?: { maxPages?: number; dpi?: number },
): Promise<Buffer[]> {
  return (await renderScannedPdfPagesWithMeta(buf, opts)).pages;
}

export function extractSafeAttachmentText(mimeType: AllowedAttachmentMime, buf: Buffer): string | undefined {
  if (!TEXT_SET.has(mimeType)) return undefined;
  let text = buf.toString('utf8').replace(/\u0000/g, '').replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=_-]{64,}/gi, '[inline base64 asset omitted]');
  if (text.length > MAX_EXTRACTED_TEXT_CHARS) text = `${text.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n\n[truncated at ${MAX_EXTRACTED_TEXT_CHARS} chars]`;
  return text.trim() || undefined;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) return isPrivateOrReservedIp(clean.slice(7));
  const fam = isIP(clean);
  if (fam === 4) {
    const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (fam === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (/^(0*:0*|::|fc|fd|fe[89ab]|fec|ff|64:ff9b:|100::|2001:db8:|2001:0?:|2002:)/i.test(clean)) return true;
    return false;
  }
  return true;
}

// Strictly O(N) linear-time HTML-to-text extractor (no backtracking regexes on untrusted HTML).
export function htmlToSafePlainText(html: string): string {
  const skipTags = ['script', 'style', 'noscript', 'svg'];
  const lower = html.toLowerCase();
  const out: string[] = [];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(html.slice(lt));
      break;
    }
    const tagRaw = lower.slice(lt + 1, gt).trim();
    const tagName = tagRaw.split(/[\s/>]/, 1)[0] ?? '';
    if (skipTags.includes(tagName) && !tagRaw.endsWith('/')) {
      const closeMarker = `</${tagName}`;
      const closeIdx = lower.indexOf(closeMarker, gt + 1);
      if (closeIdx === -1) break;
      const closeGt = html.indexOf('>', closeIdx + closeMarker.length);
      i = closeGt === -1 ? n : closeGt + 1;
      out.push(' ');
      continue;
    }
    out.push(' ');
    i = gt + 1;
  }
  return out
    .join('')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .split('\n')
    .map((line) => line.trim().split(/\s+/).filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n');
}

const MAX_URL_FETCH_BYTES = 25 * 1024 * 1024;
const MAX_URL_REDIRECTS = 3;
const URL_FETCH_TIMEOUT_MS = 25_000;
const ALLOWED_REMOTE_TYPES = new Set([
  'text/html',
  'text/plain',
  'text/markdown',
  'application/json',
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

interface RemoteHopResponse { status: number; location?: string; contentType: string; body: Buffer }

function pinnedHttpsGet(parsed: URL, resolvedIp: string): Promise<RemoteHopResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const req = httpsRequest(
      {
        host: resolvedIp,
        port: 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        servername: parsed.hostname,
        headers: {
          Host: parsed.host,
          'User-Agent': 'CouncilIt-EvidenceFetch/1.0',
          Accept: 'text/html,text/plain,text/markdown,application/json,application/pdf,image/jpeg,image/png,image/webp;q=0.9',
          'Accept-Encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        const contentType = String(res.headers['content-type'] ?? 'text/plain').split(';')[0].trim().toLowerCase();
        const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
        if ((status >= 300 && status < 400) || status < 200 || !ALLOWED_REMOTE_TYPES.has(contentType)) {
          res.destroy();
          settle(() => resolve({ status, location, contentType, body: Buffer.alloc(0) }));
          return;
        }
        if (encoding && encoding !== 'identity') {
          res.destroy();
          settle(() => reject(new ProtocolError('URL_FETCH_FAILED', 'Compressed remote responses are not supported.')));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_URL_FETCH_BYTES) {
            res.destroy();
            settle(() => reject(new ProtocolError('ATTACHMENT_TOO_LARGE', 'Remote URL response exceeds the 25 MB safety cap.')));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => settle(() => resolve({ status, location, contentType, body: Buffer.concat(chunks) })));
        res.on('error', (err) => settle(() => reject(err)));
      },
    );
    const deadline = setTimeout(() => {
      req.destroy(new ProtocolError('URL_FETCH_FAILED', 'Remote URL timed out after 25s.'));
    }, URL_FETCH_TIMEOUT_MS);
    req.on('error', (err) => settle(() => reject(err)));
    req.end();
  });
}

async function fetchViaImpl(fetchImpl: typeof fetch, parsed: URL): Promise<RemoteHopResponse> {
  const res = await fetchImpl(parsed.toString(), {
    method: 'GET',
    redirect: 'manual',
    headers: { 'User-Agent': 'CouncilIt-EvidenceFetch/1.0', Accept: 'text/html,text/plain,text/markdown,application/json,application/pdf,image/jpeg,image/png,image/webp;q=0.9', 'Accept-Encoding': 'identity' },
    signal: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS),
  });
  const contentType = (res.headers.get('content-type') ?? 'text/plain').split(';')[0].trim().toLowerCase();
  const location = res.headers.get('location') ?? undefined;
  if (!res.ok || !ALLOWED_REMOTE_TYPES.has(contentType)) {
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, location, contentType, body: Buffer.alloc(0) };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_URL_FETCH_BYTES) throw new ProtocolError('ATTACHMENT_TOO_LARGE', 'Remote URL response exceeds the 25 MB safety cap.');
  return { status: res.status, location, contentType, body: buf };
}

export async function fetchSafeUrlEvidence(
  rawUrl: string,
  deps?: { fetchImpl?: typeof fetch; lookupImpl?: (host: string) => Promise<string[]> },
): Promise<{ filename: string; mimeType: AllowedAttachmentMime; contentBase64: string; sizeBytes: number; sourceUrl: string }> {
  const lookupFn = deps?.lookupImpl ?? (async (host: string) => (await dnsLookup(host, { all: true })).map((r) => r.address));
  const validateHop = async (candidate: string): Promise<{ parsed: URL; resolvedIp: string }> => {
    let parsed: URL;
    try { parsed = new URL(candidate); } catch { throw new ProtocolError('INVALID_URL', 'Please enter a valid https:// URL.'); }
    if (parsed.protocol !== 'https:') throw new ProtocolError('INVALID_URL', 'Only https:// URLs are allowed for evidence fetch.');
    if (parsed.username || parsed.password) throw new ProtocolError('INVALID_URL', 'URLs with embedded credentials are not allowed.');
    if (parsed.port && parsed.port !== '443') throw new ProtocolError('INVALID_URL', 'Only standard HTTPS port 443 is allowed.');
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new ProtocolError('FORBIDDEN_URL', 'Private or local network hosts are blocked.');
    }
    if (isIP(host)) {
      if (isPrivateOrReservedIp(host)) throw new ProtocolError('FORBIDDEN_URL', 'Private or reserved IP addresses are blocked.');
      return { parsed, resolvedIp: host };
    }
    const ips = await lookupFn(host).catch(() => []);
    if (ips.length === 0 || ips.some((ip) => isPrivateOrReservedIp(ip))) {
      throw new ProtocolError('FORBIDDEN_URL', 'Hostname could not be safely resolved to a public IP.');
    }
    return { parsed, resolvedIp: ips[0] };
  };

  let hopTarget = await validateHop(rawUrl.trim());
  let reply: RemoteHopResponse = { status: 0, contentType: 'text/plain', body: Buffer.alloc(0) };
  for (let hop = 0; hop <= MAX_URL_REDIRECTS; hop += 1) {
    reply = deps?.fetchImpl
      ? await fetchViaImpl(deps.fetchImpl, hopTarget.parsed)
      : await pinnedHttpsGet(hopTarget.parsed, hopTarget.resolvedIp);
    if (reply.status >= 300 && reply.status < 400) {
      if (!reply.location || hop === MAX_URL_REDIRECTS) throw new ProtocolError('INVALID_URL', 'URL exceeded maximum redirect hops.');
      hopTarget = await validateHop(new URL(reply.location, hopTarget.parsed).toString());
      continue;
    }
    break;
  }

  if (reply.status < 200 || reply.status >= 300) {
    throw new ProtocolError('URL_FETCH_FAILED', `Failed to fetch URL (HTTP ${reply.status || 'network_error'}).`);
  }
  if (!ALLOWED_REMOTE_TYPES.has(reply.contentType)) {
    throw new ProtocolError('INVALID_URL', `Unsupported remote content type '${reply.contentType}'.`);
  }

  const sanitizedSourceUrl = `${hopTarget.parsed.origin}${hopTarget.parsed.pathname}`;
  const slug = sanitizeFilename(`${hopTarget.parsed.hostname}${hopTarget.parsed.pathname.replace(/\//g, '_')}`).replace(/\.+$/, '');
  if (reply.contentType === 'application/pdf') {
    if (reply.body.length < 5 || reply.body.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new ProtocolError('INVALID_ATTACHMENT', 'Remote URL claimed application/pdf but lacked %PDF- header.');
    }
    return { filename: slug.endsWith('.pdf') ? slug : `${slug}.pdf`, mimeType: 'application/pdf', contentBase64: reply.body.toString('base64'), sizeBytes: reply.body.length, sourceUrl: sanitizedSourceUrl };
  }
  if (isVisionImageMime(reply.contentType)) {
    const cleanImg =
      reply.contentType === 'image/png'
        ? stripPngMetadata(reply.body).buffer
        : reply.contentType === 'image/webp'
          ? stripWebpMetadata(reply.body).buffer
          : stripJpegExif(reply.body).buffer;
    const ext = reply.contentType === 'image/png' ? '.png' : reply.contentType === 'image/webp' ? '.webp' : '.jpg';
    return {
      filename: slug.toLowerCase().endsWith(ext) ? slug : `${slug || 'web-image'}${ext}`,
      mimeType: reply.contentType,
      contentBase64: cleanImg.toString('base64'),
      sizeBytes: cleanImg.length,
      sourceUrl: sanitizedSourceUrl,
    };
  }

  const rawText = reply.body.toString('utf8').replace(/\u0000/g, '');
  const extracted = reply.contentType === 'text/html' ? htmlToSafePlainText(rawText) : rawText.trim();
  const fullBody = `Source URL: ${sanitizedSourceUrl}\n\n${extracted}`;
  const body =
    fullBody.length > MAX_EXTRACTED_TEXT_CHARS
      ? `${fullBody.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n\n[truncated at ${MAX_EXTRACTED_TEXT_CHARS} chars]`
      : fullBody;
  const outBuf = Buffer.from(body, 'utf8');
  return { filename: `${slug || 'web-evidence'}.txt`, mimeType: 'text/plain', contentBase64: outBuf.toString('base64'), sizeBytes: outBuf.length, sourceUrl: sanitizedSourceUrl };
}

export async function prepareAttachmentUpload(params: {
  rawInput: unknown; councilId: string; workspaceId: WorkspaceId; dataClass: DataClass;
  allowedSeatIds?: string[]; existingCount: number; existingTotalBytes: number;
  existingAttachments?: CouncilAttachment[]; now?: Date;
  pdfExtractImpl?: (buf: Buffer) => Promise<string>;
  pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
  imageNormalizeImpl?: (buf: Buffer, mimeType: VisionImageMime) => Promise<{ buffer: Buffer; mimeType: VisionImageMime; normalized: boolean }>;
}): Promise<{ meta: CouncilAttachment; file: StoredAttachmentFile; duplicate?: boolean; derivedAttachments?: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> }> {
  const parsed = AttachmentUploadInputSchema.safeParse(params.rawInput);
  if (!parsed.success) throw new ProtocolError('INVALID_ATTACHMENT', parsed.error.issues[0]?.message ?? 'Invalid attachment payload.');
  let restrictedSeats: string[] | null = null;
  if (parsed.data.restrictedSeats !== undefined && parsed.data.restrictedSeats !== null) {
    const valid = params.allowedSeatIds ? new Set(params.allowedSeatIds) : null;
    const deduped = [...new Set(parsed.data.restrictedSeats)];
    if (deduped.length === 0) throw new ProtocolError('INVALID_ATTACHMENT', 'restrictedSeats must be non-empty or null.');
    if (valid && deduped.some((id) => !valid.has(id))) throw new ProtocolError('INVALID_ATTACHMENT', 'restrictedSeats contains an unknown seatId.');
    restrictedSeats = deduped;
  }
  const filename = sanitizeFilename(parsed.data.filename);
  let mimeType: AllowedAttachmentMime = parsed.data.mimeType;
  const cleanedB64 = parsed.data.contentBase64.replace(/\s+/g, '');
  if (!cleanedB64 || cleanedB64.length % 4 !== 0 || !BASE64_RE.test(cleanedB64)) {
    throw new ProtocolError('INVALID_ATTACHMENT', 'Attachment contentBase64 is not valid base64.');
  }
  let dataBytes: Buffer = Buffer.from(cleanedB64, 'base64');
  const originalSizeBytes = dataBytes.length;
  if (dataBytes.length === 0) throw new ProtocolError('INVALID_ATTACHMENT', 'Attachment cannot be empty.');
  if (dataBytes.length > MAX_ATTACHMENT_BYTES) {
    throw new ProtocolError('ATTACHMENT_TOO_LARGE', `Attachment '${filename}' exceeds the ${formatMb(MAX_ATTACHMENT_BYTES)} per-file limit.`);
  }

  let exifStripped = false;
  let normalized = false;
  if (mimeType === 'image/jpeg') ({ buffer: dataBytes, stripped: exifStripped } = stripJpegExif(dataBytes));
  else if (mimeType === 'image/png') ({ buffer: dataBytes, stripped: exifStripped } = stripPngMetadata(dataBytes));
  else if (mimeType === 'image/webp') ({ buffer: dataBytes, stripped: exifStripped } = stripWebpMetadata(dataBytes));
  else if (mimeType === 'application/pdf') {
    if (dataBytes.length < 5 || dataBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new ProtocolError('INVALID_ATTACHMENT', 'File bytes do not match application/pdf (%PDF- header required).');
    }
  } else {
    if (dataBytes.includes(0x00)) throw new ProtocolError('INVALID_ATTACHMENT', `Text attachment '${mimeType}' contains NUL bytes.`);
    if (mimeType === 'image/svg+xml' && !/<svg[\s>]/i.test(dataBytes.toString('utf8'))) throw new ProtocolError('INVALID_ATTACHMENT', 'Invalid SVG element.');
  }

  if (isVisionImageMime(mimeType)) {
    const normRes = await (params.imageNormalizeImpl ?? normalizeVisionImage)(dataBytes, mimeType);
    if (normRes.normalized) {
      dataBytes = normRes.buffer;
      mimeType = normRes.mimeType;
      normalized = true;
      exifStripped = true;
    }
    if (dataBytes.length > MAX_NORMALIZED_ATTACHMENT_BYTES) {
      throw new ProtocolError(
        'ATTACHMENT_TOO_LARGE',
        `Image '${filename}' exceeds the ${formatMb(MAX_NORMALIZED_ATTACHMENT_BYTES)} stored image limit.`,
      );
    }
  }

  const sha256 = createHash('sha256').update(dataBytes).digest('hex');
  const createdAt = (params.now ?? new Date()).toISOString();
  const tier: EvidenceTier = parsed.data.tier === 'supporting' ? 'supporting' : 'required';
  const sourceRef = parsed.data.sourceRef ?? { type: 'upload' as const };

  // Exact SHA-256 deduplication only when audience, tier, and sourceRef all match (never silently discards provenance or upgrades).
  if (params.existingAttachments?.length) {
    const seatsKey = (s: string[] | null) => JSON.stringify(s ? [...s].sort() : null);
    const refKey = (r: CouncilAttachment['sourceRef']) => JSON.stringify(r ?? { type: 'upload' });
    const targetSeats = seatsKey(restrictedSeats);
    const targetRef = refKey(sourceRef);
    const dup = params.existingAttachments.find(
      (a) => a.sha256 === sha256 && seatsKey(a.restrictedSeats) === targetSeats && (a.tier === 'supporting' ? 'supporting' : 'required') === tier && refKey(a.sourceRef) === targetRef,
    );
    if (dup) {
      return {
        meta: dup,
        file: {
          id: dup.id, councilId: params.councilId, workspaceId: params.workspaceId, filename: dup.filename,
          mimeType: dup.mimeType as AllowedAttachmentMime, sizeBytes: dup.sizeBytes, sha256: dup.sha256,
          dataBytes, extractedText: undefined, exifStripped: dup.exifStripped, createdAt: dup.createdAt,
        },
        duplicate: true,
      };
    }
  }

  if (params.existingCount >= MAX_ATTACHMENTS_PER_COUNCIL) {
    throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
  }
  if (params.existingTotalBytes + dataBytes.length > MAX_COUNCIL_ATTACHMENTS_BYTES) {
    throw new ProtocolError('ATTACHMENT_TOTAL_TOO_LARGE', `Total attachments exceed the ${formatMb(MAX_COUNCIL_ATTACHMENTS_BYTES)} limit.`);
  }

  const id = `att_${randomUUID().slice(0, 10)}`;
  let extractedText: string | undefined;
  let pageCount: number | undefined;
  let evidenceStatus: EvidenceStatus = 'ready';
  let derivedAttachments: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> | undefined;
  if (mimeType === 'application/pdf') {
    let needsVisionFallback = false;
    try {
      if (params.pdfExtractImpl) {
        const text = await params.pdfExtractImpl(dataBytes);
        if (text.trim()) {
          extractedText = text;
          pageCount = formatPdfPagesWithMarkers(text).pageCount;
          if (text.includes(`[truncated at ${MAX_EXTRACTED_TEXT_CHARS} chars]`)) evidenceStatus = 'truncated';
        } else {
          needsVisionFallback = true;
        }
      } else {
        const res = await extractPdfTextWithMeta(dataBytes);
        if (res.text.trim()) {
          extractedText = res.text;
          pageCount = (await getPdfPageCount(dataBytes)) ?? res.pageCount;
          if (res.truncated) evidenceStatus = 'truncated';
        } else {
          needsVisionFallback = true;
        }
      }
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'PDF_NO_TEXT') needsVisionFallback = true;
      else throw err;
    }
    if (needsVisionFallback && !params.pdfRenderPagesImpl) {
      // Store scanned/image-only PDFs natively without artificial 12-page pdftoppm rasterization so multimodal providers read all pages directly.
      pageCount = await getPdfPageCount(dataBytes);
      extractedText = `[Scanned / image-only PDF${pageCount ? ` (${pageCount} page${pageCount === 1 ? '' : 's'})` : ''} — stored natively for direct multimodal PDF analysis]`;
    } else if (needsVisionFallback) {
      if (params.existingCount + 1 >= MAX_ATTACHMENTS_PER_COUNCIL) {
        throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
      }
      const rendered = { pages: await params.pdfRenderPagesImpl!(dataBytes), truncated: false };
      const rawPages = rendered.pages;
      if (!Array.isArray(rawPages) || rawPages.length === 0) {
        throw new ProtocolError('INVALID_ATTACHMENT', 'Scanned PDF rendering produced no valid page images.');
      }
      if (params.existingCount + 1 + rawPages.length > MAX_ATTACHMENTS_PER_COUNCIL) {
        throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
      }
      const baseName = Array.from(filename.replace(/\.pdf$/i, '').trim() || 'document').slice(0, 100).join('').trim() || 'document';
      let totalPagesBytes = 0;
      derivedAttachments = [];
      for (let i = 0; i < rawPages.length; i += 1) {
        const rawPage = rawPages[i];
        if (!Buffer.isBuffer(rawPage) || rawPage.length === 0) {
          throw new ProtocolError('INVALID_ATTACHMENT', 'Rendered scanned PDF page is empty.');
        }
        if (rawPage.length > MAX_NORMALIZED_ATTACHMENT_BYTES) {
          throw new ProtocolError('ATTACHMENT_TOO_LARGE', `Rendered page ${i + 1} of '${filename}' exceeds the ${formatMb(MAX_NORMALIZED_ATTACHMENT_BYTES)} per-file limit.`);
        }
        const { buffer: pageBytes } = stripJpegExif(rawPage);
        if (pageBytes.length > MAX_NORMALIZED_ATTACHMENT_BYTES) {
          throw new ProtocolError('ATTACHMENT_TOO_LARGE', `Rendered page ${i + 1} of '${filename}' exceeds the ${formatMb(MAX_NORMALIZED_ATTACHMENT_BYTES)} per-file limit.`);
        }
        totalPagesBytes += pageBytes.length;
        if (params.existingTotalBytes + dataBytes.length + totalPagesBytes > MAX_COUNCIL_ATTACHMENTS_BYTES) {
          throw new ProtocolError('ATTACHMENT_TOTAL_TOO_LARGE', `Total attachments exceed the ${formatMb(MAX_COUNCIL_ATTACHMENTS_BYTES)} limit.`);
        }
        const pageId = `att_${randomUUID().slice(0, 10)}`;
        const pageFilename = sanitizeFilename(`${baseName}-page-${i + 1}.jpg`);
        const pageSha256 = createHash('sha256').update(pageBytes).digest('hex');
        const pageRestrictedSeats = restrictedSeats ? [...restrictedSeats] : null;
        derivedAttachments.push({
          meta: {
            id: pageId, councilId: params.councilId, filename: pageFilename, mimeType: 'image/jpeg', sizeBytes: pageBytes.length,
            sha256: pageSha256, dataClass: params.dataClass, restrictedSeats: pageRestrictedSeats,
            tier, sourceRef, evidenceStatus: 'ready', pageImagePaths: [], exifStripped: true, createdAt,
          },
          file: {
            id: pageId, councilId: params.councilId, workspaceId: params.workspaceId, filename: pageFilename, mimeType: 'image/jpeg',
            sizeBytes: pageBytes.length, sha256: pageSha256, dataBytes: pageBytes, extractedText: undefined, exifStripped: true, createdAt,
          },
        });
      }
      pageCount = derivedAttachments.length;
      if (rendered.truncated) evidenceStatus = 'truncated';
      extractedText = rendered.truncated
        ? `[Scanned PDF: rendered ${derivedAttachments.length} page image(s) for vision analysis; truncated at ${derivedAttachments.length} pages]`
        : `[Scanned PDF: rendered ${derivedAttachments.length} page image(s) for vision analysis]`;
    }
  } else {
    extractedText = extractSafeAttachmentText(mimeType, dataBytes);
    if (/truncated at \d+ (?:chars|pages)\]$/.test(extractedText ?? '')) evidenceStatus = 'truncated';
  }
  return {
    meta: {
      id, councilId: params.councilId, filename, mimeType, sizeBytes: dataBytes.length, sha256, dataClass: params.dataClass,
      restrictedSeats, tier, sourceRef, evidenceStatus,
      ...(extractedText ? { extractedChars: extractedText.length } : {}),
      ...(pageCount !== undefined ? { pageCount } : {}),
      ...(normalized ? { originalSizeBytes, normalized: true } : {}),
      pageImagePaths: derivedAttachments ? derivedAttachments.map((d) => d.meta.id) : [], exifStripped, createdAt,
    },
    file: { id, councilId: params.councilId, workspaceId: params.workspaceId, filename, mimeType, sizeBytes: dataBytes.length, sha256, dataBytes, extractedText, exifStripped, createdAt },
    ...(derivedAttachments ? { derivedAttachments } : {}),
  };
}
