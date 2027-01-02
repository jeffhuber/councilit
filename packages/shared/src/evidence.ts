import {
  VISION_IMAGE_MIMES,
  type Council,
  type CouncilAttachment,
  type EvidenceSourceRef,
  type EvidenceStatus,
  type EvidenceTier,
} from './types.js';

const VISION_MIME_SET = new Set<string>(VISION_IMAGE_MIMES);

export interface EvidenceManifestItem {
  id: string;
  filename: string;
  mimeType: string;
  kind: 'image' | 'pdf' | 'text';
  sizeBytes: number;
  sha256: string;
  tier: EvidenceTier;
  status: EvidenceStatus;
  extractedChars?: number;
  pageCount?: number;
  normalized?: boolean;
  sourceRef?: EvidenceSourceRef;
  placeholder: string;
  createdAt: string;
}

export interface EvidenceManifest {
  councilId: string;
  evidenceRevision: number;
  totalFiles: number;
  requiredFiles: number;
  supportingFiles: number;
  imageFiles: number;
  documentFiles: number;
  totalBytes: number;
  truncatedFiles: string[];
  failedFiles: string[];
  items: EvidenceManifestItem[];
}

export function resolveAttachmentTier(att: Pick<CouncilAttachment, 'tier'>): EvidenceTier {
  return att.tier === 'supporting' ? 'supporting' : 'required';
}

// Deterministic, zero-LLM evidence inventory safe to inject into Blind Round 1 prompts without framing bias.
export function buildEvidenceManifest(
  council: Pick<Council, 'id' | 'attachments' | 'evidenceRevision'>,
  seatId?: string,
): EvidenceManifest {
  const all = council.attachments ?? [];
  const items: EvidenceManifestItem[] = [];
  const truncatedFiles: string[] = [];
  const failedFiles: string[] = [];
  let requiredFiles = 0;
  let supportingFiles = 0;
  let imageFiles = 0;
  let documentFiles = 0;
  let totalBytes = 0;

  const hasRestricted = all.some((a) => Boolean(a.restrictedSeats));
  all.forEach((att, idx) => {
    if (seatId && att.restrictedSeats && !att.restrictedSeats.includes(seatId)) return;
    const tier = resolveAttachmentTier(att);
    const inferredTruncated = /truncated at \d+ (?:chars|pages)\]$/.test(att.extractedMarkdown ?? '');
    const status: EvidenceStatus = att.evidenceStatus ?? (inferredTruncated ? 'truncated' : 'ready');
    const kind: EvidenceManifestItem['kind'] = VISION_MIME_SET.has(att.mimeType)
      ? 'image'
      : att.mimeType === 'application/pdf'
        ? 'pdf'
        : 'text';
    const placeholder = hasRestricted ? `attachment:${att.id}` : `{{attachment:${idx + 1}}}`;
    if (tier === 'required') requiredFiles += 1;
    else supportingFiles += 1;
    if (kind === 'image') imageFiles += 1;
    else documentFiles += 1;
    totalBytes += att.sizeBytes;
    if (status === 'truncated') truncatedFiles.push(att.id);
    if (status === 'failed') failedFiles.push(att.id);

    items.push({
      id: att.id, filename: att.filename, mimeType: att.mimeType, kind, sizeBytes: att.sizeBytes,
      sha256: att.sha256, tier, status, placeholder, createdAt: att.createdAt,
      ...(att.extractedChars !== undefined ? { extractedChars: att.extractedChars } : {}),
      ...(att.pageCount !== undefined ? { pageCount: att.pageCount } : {}),
      ...(att.normalized !== undefined ? { normalized: att.normalized } : {}),
      ...(att.sourceRef ? { sourceRef: att.sourceRef } : {}),
    });
  });

  return {
    councilId: council.id,
    evidenceRevision: council.evidenceRevision ?? (all.length > 0 ? 1 : 0),
    totalFiles: items.length, requiredFiles, supportingFiles, imageFiles, documentFiles,
    totalBytes, truncatedFiles, failedFiles, items,
  };
}

const MAX_PAGE_RANGE_SEGMENTS = 20;
const MAX_PAGE_NUMBER = 10_000;
const MAX_PAGE_RANGE_PAGES = 50;

export type ParsePageRangeResult = { ok: true; pages: number[] } | { ok: false; error: string };

export function parsePageRange(spec: string, maxPages?: number): ParsePageRangeResult {
  if (typeof spec !== 'string' || !spec.trim()) return { ok: false, error: 'Page range must be a non-empty string.' };
  if (maxPages !== undefined && (!Number.isInteger(maxPages) || maxPages < 1)) return { ok: false, error: 'maxPages must be a positive integer.' };
  const segments = spec.trim().split(',');
  if (segments.length > MAX_PAGE_RANGE_SEGMENTS) return { ok: false, error: `Page range exceeds maximum of ${MAX_PAGE_RANGE_SEGMENTS} segments.` };
  const pages = new Set<number>();
  for (const raw of segments) {
    const seg = raw.trim();
    const m = /^(\d+)(?:-(\d+))?$/.exec(seg);
    if (!m) return { ok: false, error: `Malformed page range segment '${seg}'. Expected N or A-B.` };
    const start = Number(m[1]);
    const end = Number(m[2] ?? m[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end > MAX_PAGE_NUMBER) {
      return { ok: false, error: `Page numbers in '${seg}' must be between 1 and ${MAX_PAGE_NUMBER}.` };
    }
    if (start > end) return { ok: false, error: `Reversed page range '${seg}' (${start} > ${end}).` };
    if (maxPages !== undefined && end > maxPages) return { ok: false, error: `Requested page ${end} exceeds document page count (${maxPages}).` };
    if (end - start + 1 > MAX_PAGE_RANGE_PAGES) return { ok: false, error: `Page range '${seg}' exceeds maximum of ${MAX_PAGE_RANGE_PAGES} pages.` };
    for (let p = start; p <= end; p += 1) {
      pages.add(p);
      if (pages.size > MAX_PAGE_RANGE_PAGES) return { ok: false, error: `Total distinct requested pages exceeds maximum of ${MAX_PAGE_RANGE_PAGES}.` };
    }
  }
  return { ok: true, pages: Array.from(pages).sort((a, b) => a - b) };
}

export type ExtractEvidencePageRangeResult =
  | { ok: true; pages: number[]; matchedPages: number[]; missingPages: number[]; text: string }
  | { ok: false; error: string };

export function extractEvidencePageRange(rawText: string, pageRange: string, maxPages?: number): ExtractEvidencePageRangeResult {
  if (typeof rawText !== 'string') return { ok: false, error: 'rawText must be a string.' };
  const parsed = parsePageRange(pageRange, maxPages);
  if (!parsed.ok) return parsed;

  const pageLines = new Map<number, string[]>();
  const upperBound = maxPages ?? MAX_PAGE_NUMBER;
  let currentPage: number | null = null;
  for (const line of rawText.replace(/\r\n/g, '\n').split('\n')) {
    const marker = /^\[Page (\d+)\][ \t]*$/.exec(line);
    const pageNum = marker ? Number(marker[1]) : NaN;
    if (marker && Number.isSafeInteger(pageNum) && pageNum >= 1 && pageNum <= upperBound) {
      currentPage = pageNum;
      if (!pageLines.has(pageNum)) pageLines.set(pageNum, []);
    } else if (currentPage !== null) {
      pageLines.get(currentPage)!.push(line);
    } else if (maxPages === 1 && line.trim()) {
      currentPage = 1;
      pageLines.set(1, [line]);
    }
  }
  if (pageLines.size === 0 && rawText.trim() && (maxPages === undefined || maxPages === 1)) {
    pageLines.set(1, [rawText.trim()]);
  }

  const matchedPages: number[] = [];
  const missingPages: number[] = [];
  const chunks: string[] = [];
  for (const page of parsed.pages) {
    const lines = pageLines.get(page);
    if (!lines) { missingPages.push(page); continue; }
    const body = lines.join('\n').trim();
    matchedPages.push(page);
    chunks.push(body ? `[Page ${page}]\n${body}` : `[Page ${page}]`);
  }
  return { ok: true, pages: parsed.pages, matchedPages, missingPages, text: chunks.join('\n\n') };
}

export interface OutOfRangePageCitation {
  attachmentId: string;
  filename: string;
  page: number;
  pageCount: number;
}

export interface EvidenceCitationValidation {
  validAttachmentIds: string[];
  unknownAttachmentIds: string[];
  restrictedAttachmentIds: string[];
  outOfRangePages: OutOfRangePageCitation[];
}

const ATT_ID_RE = /(?<![a-zA-Z0-9_-])(_{0,2})(att_[a-zA-Z0-9_-]{1,64})(?![a-zA-Z0-9_-])/g;
const ADJACENT_PAGE_RE =
  /^[`*_~]*(?:#page=(\d+)|[\s,;:]*[\[(][\s`*_~]*(?:pp?\.?|pages?)\s*(\d+(?:\s*(?:[-–,&]|\band\b)\s*\d+)*)(?![a-zA-Z0-9_-])|[\s,;:]+[`*_~]*(?:pp?\.?|pages?)\s*(\d+(?:\s*(?:[-–,&]|\band\b)\s*\d+)*)(?![a-zA-Z0-9_-]))/i;
const IDENT_CHAR_RE = /[a-zA-Z0-9_-]/;

function extractAdjacentPages(tail: string): number[] {
  const m = ADJACENT_PAGE_RE.exec(tail.slice(0, 512));
  const raw = m?.slice(1).find(Boolean);
  return raw ? (raw.match(/\d+/g) ?? []).map(Number).filter(Number.isSafeInteger) : [];
}

export function validateEvidenceCitations(council: Pick<Council, 'attachments'>, texts: string[], options?: { seatId?: string }): EvidenceCitationValidation {
  const attachments = council.attachments ?? [];
  const byId = new Map(attachments.map((att) => [att.id, att]));
  const isRestricted = (att: CouncilAttachment) =>
    Boolean(options?.seatId && att.restrictedSeats && !att.restrictedSeats.includes(options.seatId));

  const valid = new Set<string>();
  const unknown = new Set<string>();
  const restricted = new Set<string>();
  const outOfRange = new Map<string, OutOfRangePageCitation>();
  const checkPages = (att: CouncilAttachment, pages: number[]) => {
    if (!Number.isInteger(att.pageCount) || (att.pageCount ?? 0) < 1) return;
    for (const page of pages) {
      if (page < 1 || page > att.pageCount!) {
        outOfRange.set(`${att.id}:${page}`, { attachmentId: att.id, filename: att.filename, page, pageCount: att.pageCount! });
      }
    }
  };

  const byFilename = new Map<string, CouncilAttachment[]>();
  for (const att of attachments) {
    if (att.filename.trim().length < 3) continue;
    const key = att.filename.toLowerCase();
    byFilename.set(key, [...(byFilename.get(key) ?? []), att]);
  }
  const sortedFilenames = Array.from(byFilename.entries()).sort((a, b) => b[0].length - a[0].length);

  for (const text of texts) {
    if (typeof text !== 'string' || !text) continue;
    ATT_ID_RE.lastIndex = 0;
    for (let match = ATT_ID_RE.exec(text); match !== null; match = ATT_ID_RE.exec(text)) {
      const lead = match[1]!;
      let id = match[2]!;
      if (lead && !byId.has(id) && id.endsWith(lead)) id = id.slice(0, -lead.length);
      const end = match.index + match[0].length;
      if (text[end] === '.' && IDENT_CHAR_RE.test(text[end + 1] ?? '')) continue;
      const att = byId.get(id);
      if (!att) { unknown.add(id); continue; }
      if (isRestricted(att)) { restricted.add(id); continue; }
      valid.add(id);
      checkPages(att, extractAdjacentPages(text.slice(end)));
    }

    const lower = text.toLowerCase();
    const matchedSpans: Array<[number, number]> = [];
    for (const [fnameLower, matchingAtts] of sortedFilenames) {
      for (let from = lower.indexOf(fnameLower); from !== -1; from = lower.indexOf(fnameLower, from + fnameLower.length)) {
        const end = from + fnameLower.length;
        if (matchedSpans.some(([s, e]) => from >= s && end <= e)) continue;
        const isMdUnderscore = (pos: number, dir: -1 | 1) =>
          text[pos] === '_' && !IDENT_CHAR_RE.test((text[pos + dir] === '_' ? text[pos + dir * 2] : text[pos + dir]) ?? '');
        const before = from > 0 ? text[from - 1]! : '';
        const after = end < text.length ? text[end]! : '';
        if ((before && ((IDENT_CHAR_RE.test(before) && !isMdUnderscore(from - 1, -1)) || before === '.')) ||
            (after && ((IDENT_CHAR_RE.test(after) && !isMdUnderscore(end, 1)) || (after === '.' && IDENT_CHAR_RE.test(text[end + 1] ?? ''))))) continue;
        matchedSpans.push([from, end]);
        const visibleMatches = matchingAtts.filter((a) => !isRestricted(a));
        if (visibleMatches.length === 0) { matchingAtts.forEach((a) => restricted.add(a.id)); continue; }
        visibleMatches.forEach((a) => valid.add(a.id));
        const pages = extractAdjacentPages(text.slice(end));
        if (pages.length > 0 && visibleMatches.every((a) => Number.isInteger(a.pageCount) && (a.pageCount ?? 0) >= 1)) {
          checkPages(visibleMatches.reduce((best, a) => ((a.pageCount ?? 0) > (best.pageCount ?? 0) ? a : best)), pages);
        }
      }
    }
  }

  return {
    validAttachmentIds: Array.from(valid),
    unknownAttachmentIds: Array.from(unknown),
    restrictedAttachmentIds: Array.from(restricted),
    outOfRangePages: Array.from(outOfRange.values()),
  };
}
