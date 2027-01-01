import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Council, CouncilAttachment } from '@councilit/shared';
import {
  AlertTriangle, ChevronLeft, ChevronRight, Download, FileText,
  Image as ImageIcon, ShieldAlert, X, ZoomIn, ZoomOut,
} from 'lucide-react';

const VISION_MIMES = new Set<string>(['image/jpeg', 'image/png', 'image/webp']);
const SAFE_IMAGE_URI_RE = /^data:image\/(?:jpeg|png|webp);base64,/i;
const MAX_PREVIEW_CHARS = 120_000;
const HASH_REF_RE = /(?:^|[^a-zA-Z0-9_/#-])(?:(?:attachment|evidence)\s*)?#([1-9]\d{0,3})(?![a-zA-Z0-9_-])/gi;
const PAGE_HINT_RE = /(?:\[\s*(?:pages?|pp?\.)\s*([1-9]\d{0,4})\s*\]|\b(?:pages?\s+|pp?\.\s*)([1-9]\d{0,4})\b)/i;
const PREFIX_PAGE_RE = /(?:\[\s*(?:pages?|pp?\.)\s*([1-9]\d{0,4})\s*\]|\b(?:pages?\s+|pp?\.\s*)([1-9]\d{0,4})\b)\s*(?:of\s+)?$/i;

export interface EvidenceCitation {
  attachment: CouncilAttachment;
  index: number;
  pageHint?: number;
}

export interface CitationChipsProps {
  citations: EvidenceCitation[];
  onOpenAttachment: (attachmentId: string) => void;
}

export interface EvidenceLightboxProps {
  council: Council;
  attachmentId: string | null;
  imageUris: Map<string, string>;
  ownerKey: string;
  onClose: () => void;
  onSelectAttachment: (id: string) => void;
}

const isIdent = (ch: string | undefined) => ch !== undefined && /[a-z0-9_-]/i.test(ch);
const isBoundaryBefore = (s: string, i: number) => i === 0 || !isIdent(s[i - 1]);
const isBoundaryAfter = (s: string, end: number) =>
  end >= s.length || (!isIdent(s[end]) && !(s[end] === '.' && end + 1 < s.length && /[a-z0-9]/i.test(s[end + 1]!)));
const isSafeImageUri = (uri: string | undefined): uri is string => typeof uri === 'string' && SAFE_IMAGE_URI_RE.test(uri);
const overlaps = (ranges: Array<[number, number]>, a: number, b: number) => ranges.some(([x, y]) => a < y && b > x);
const normalizeMime = (mime: string) => mime.split(';')[0]!.trim().toLowerCase();

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resolveStatus(att: CouncilAttachment): 'ready' | 'truncated' | 'failed' {
  if (att.evidenceStatus) return att.evidenceStatus;
  return /truncated at \d+ (?:chars|pages)\]$/.test(att.extractedMarkdown ?? '') ? 'truncated' : 'ready';
}

function sliceClause(slice: string): string {
  const nl = slice.indexOf('\n');
  const trimmed = nl >= 0 ? slice.slice(0, nl) : slice;
  const end = trimmed.search(/(?:[!?]|(?<!\b[pP]{1,2})\.(?:\s|$))/);
  return end >= 0 ? trimmed.slice(0, end) : trimmed;
}

function parsePageHint(slice: string, re: RegExp): number | undefined {
  const m = re.exec(slice);
  const n = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function scanLiterals(
  haystack: string,
  original: string,
  entries: Array<{ idx: number; needle: string }>,
  consumed: Array<[number, number]>,
  hits: Array<{ idx: number; start: number; end: number }>,
): void {
  for (const { idx, needle } of entries) {
    let pos = 0;
    while (pos < haystack.length) {
      const start = haystack.indexOf(needle, pos);
      if (start === -1) break;
      const end = start + needle.length;
      if (isBoundaryBefore(original, start) && isBoundaryAfter(original, end) && !overlaps(consumed, start, end)) {
        consumed.push([start, end]);
        hits.push({ idx, start, end });
      }
      pos = start + 1;
    }
  }
}

export function extractEvidenceCitations(text: string, attachments: CouncilAttachment[]): EvidenceCitation[] {
  if (!text || attachments.length === 0) return [];
  const consumed: Array<[number, number]> = [];
  const hits: Array<{ idx: number; start: number; end: number }> = [];

  const byFilename = attachments
    .map((a, idx) => ({ idx, needle: a.filename.trim().toLowerCase() }))
    .filter((e) => e.needle.length > 0)
    .sort((a, b) => b.needle.length - a.needle.length || a.idx - b.idx);
  scanLiterals(text.toLowerCase(), text, byFilename, consumed, hits);

  const byId = attachments
    .map((a, idx) => ({ idx, needle: a.id.trim() }))
    .filter((e) => e.needle.length > 0)
    .sort((a, b) => b.needle.length - a.needle.length || a.idx - b.idx);
  scanLiterals(text, text, byId, consumed, hits);

  HASH_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HASH_REF_RE.exec(text)) !== null) {
    const oneBased = Number(m[1]);
    if (!Number.isInteger(oneBased) || oneBased < 1 || oneBased > attachments.length) continue;
    const raw = m[0];
    const hasSep = raw.indexOf('#') > 0 && !/^(?:attachment|evidence)/i.test(raw);
    const start = m.index + (hasSep ? 1 : 0);
    const end = m.index + raw.length;
    if (!overlaps(consumed, start, end)) {
      consumed.push([start, end]);
      hits.push({ idx: oneBased - 1, start, end });
    }
  }

  hits.sort((a, b) => a.start - b.start || a.idx - b.idx);
  const deduped = new Map<string, EvidenceCitation>();
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    const att = attachments[hit.idx]!;
    const nextStart = i + 1 < hits.length ? hits[i + 1]!.start : text.length;
    const prevEnd = i > 0 ? hits[i - 1]!.end : 0;
    let suffixEnd = Math.min(nextStart, hit.end + 36);
    while (suffixEnd < nextStart && /\d/.test(text[suffixEnd] ?? '')) suffixEnd += 1;
    const rawSuffix = text.slice(hit.end, suffixEnd);
    const belongsToNext = i + 1 < hits.length && PREFIX_PAGE_RE.test(rawSuffix);
    const pageHint =
      (belongsToNext ? undefined : parsePageHint(sliceClause(rawSuffix), PAGE_HINT_RE)) ??
      parsePageHint(text.slice(Math.max(prevEnd, hit.start - 24), hit.start), PREFIX_PAGE_RE);
    const existing = deduped.get(att.id);
    if (!existing) {
      deduped.set(att.id, { attachment: att, index: hit.idx + 1, ...(pageHint !== undefined ? { pageHint } : {}) });
    } else if (existing.pageHint === undefined && pageHint !== undefined) {
      existing.pageHint = pageHint;
    }
  }
  return Array.from(deduped.values());
}

export function CitationChips({ citations, onOpenAttachment }: CitationChipsProps) {
  if (citations.length === 0) return null;
  return (
    <div className="attach-strip" role="group" aria-label="Evidence citations" style={{ gap: 6 }}>
      {citations.map((c) => {
        const isImg = VISION_MIMES.has(normalizeMime(c.attachment.mimeType));
        const page = c.pageHint !== undefined ? ` p.${c.pageHint}` : '';
        return (
          <button
            key={c.attachment.id}
            type="button"
            className="attach-chip"
            style={{ cursor: 'pointer', padding: '3px 8px' }}
            onClick={() => onOpenAttachment(c.attachment.id)}
            title={`Inspect evidence #${c.index}: ${c.attachment.filename}${page}`}
            aria-label={`Open evidence #${c.index} ${c.attachment.filename}${page}`}
          >
            {isImg ? <ImageIcon size={12} /> : <FileText size={12} />}
            <span style={{ fontWeight: 600, fontFamily: 'var(--font-mono)', fontSize: 11 }}>#{c.index}</span>
            <span style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {c.attachment.filename}
            </span>
            {c.pageHint !== undefined && <span className="pill" style={{ padding: '0 5px', fontSize: 10 }}>p.{c.pageHint}</span>}
          </button>
        );
      })}
    </div>
  );
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Failed to read attachment blob'));
    reader.readAsDataURL(blob);
  });
}

const PRE_STYLE: React.CSSProperties = {
  margin: 0, padding: 14, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)',
  color: 'var(--ink)', fontFamily: 'var(--font-mono)', fontSize: 12.5, lineHeight: 1.55,
  whiteSpace: 'pre-wrap', wordBreak: 'break-word',
};
const MONO_PILL: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 11 };

export function EvidenceLightbox({
  council, attachmentId, imageUris, ownerKey, onClose, onSelectAttachment,
}: EvidenceLightboxProps) {
  const attachments = council.attachments ?? [];
  const currentIdx = useMemo(() => (attachmentId ? attachments.findIndex((a) => a.id === attachmentId) : -1), [attachments, attachmentId]);
  const att = currentIdx >= 0 ? attachments[currentIdx]! : null;

  const [zoomed, setZoomed] = useState(false);
  const [fetchedImg, setFetchedImg] = useState<{ key: string; uri: string } | null>(null);
  const [fetchedTxt, setFetchedTxt] = useState<{ key: string; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);

  const objectUrlsRef = useRef<Set<string>>(new Set());
  const revokeTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const dlAbortRef = useRef<AbortController | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onSelectRef = useRef(onSelectAttachment);
  onSelectRef.current = onSelectAttachment;

  const isOpen = att !== null;
  useEffect(() => {
    if (!isOpen) return;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => { prev?.focus(); };
  }, [isOpen]);

  const cleanupDownloads = useCallback(() => {
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    for (const t of revokeTimersRef.current) clearTimeout(t);
    revokeTimersRef.current.clear();
    for (const u of objectUrlsRef.current) URL.revokeObjectURL(u);
    objectUrlsRef.current.clear();
  }, []);

  useEffect(() => cleanupDownloads, [cleanupDownloads]);

  useEffect(() => {
    setZoomed(false);
    setPreviewErr(null);
    setDownloadErr(null);
    setDownloading(false);
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
  }, [att?.id, council.id]);

  useEffect(() => {
    if (!att) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (e.key === 'Escape') { e.preventDefault(); onCloseRef.current(); }
      else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && attachments.length > 1) {
        e.preventDefault();
        const delta = e.key === 'ArrowLeft' ? -1 : 1;
        onSelectRef.current(attachments[(currentIdx + delta + attachments.length) % attachments.length]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [att, attachments, currentIdx]);

  const attId = att?.id ?? null;
  const attMime = att?.mimeType ?? '';
  const cacheKey = attId ? `${council.id}:${attId}` : '';
  const isImg = attId ? VISION_MIMES.has(normalizeMime(attMime)) : false;
  const cachedUri = attId ? imageUris.get(attId) : undefined;
  const safeCachedUri = isSafeImageUri(cachedUri) ? cachedUri : undefined;
  const inlineText = att ? (att.extractedMarkdown?.trim() ? att.extractedMarkdown : att.transcript?.trim() ? att.transcript : '') : '';

  useEffect(() => {
    if (!attId || (isImg && safeCachedUri) || (!isImg && inlineText.length > 0)) { setLoading(false); return; }
    const ctrl = new AbortController();
    let active = true;
    const headers: Record<string, string> = ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {};
    const base = `/api/councils/${encodeURIComponent(council.id)}/attachments/${encodeURIComponent(attId)}`;
    setLoading(true);
    setPreviewErr(null);

    fetch(isImg ? base : `${base}?format=text`, { headers, credentials: 'include', signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Preview unavailable (HTTP ${res.status}).`);
        if (isImg) {
          const blob = await res.blob();
          if (!VISION_MIMES.has(normalizeMime(blob.type || attMime))) throw new Error('Unsupported image content type.');
          const uri = await blobToDataUrl(blob);
          if (!isSafeImageUri(uri)) throw new Error('Blocked non-raster image preview.');
          if (active) setFetchedImg({ key: cacheKey, uri });
        } else {
          const text = await res.text();
          if (active) setFetchedTxt({ key: cacheKey, text });
        }
      })
      .catch((err) => { if (active && !ctrl.signal.aborted) setPreviewErr(err instanceof Error ? err.message : 'Unable to load preview.'); })
      .finally(() => { if (active && !ctrl.signal.aborted) setLoading(false); });

    return () => { active = false; ctrl.abort(); };
  }, [attId, attMime, cacheKey, council.id, inlineText, isImg, ownerKey, safeCachedUri]);

  if (!att) return null;

  const status = resolveStatus(att);
  const tierLabel = att.tier === 'supporting' ? 'Supporting' : 'Required';
  const activeImgUri = safeCachedUri ?? (fetchedImg?.key === cacheKey && isSafeImageUri(fetchedImg.uri) ? fetchedImg.uri : null);
  const rawText = inlineText.length > 0 ? inlineText : fetchedTxt?.key === cacheKey ? fetchedTxt.text : '';
  const textTruncated = rawText.length > MAX_PREVIEW_CHARS;
  const boundedText = textTruncated ? rawText.slice(0, MAX_PREVIEW_CHARS) : rawText;

  const handleDownload = async () => {
    dlAbortRef.current?.abort();
    const ctrl = new AbortController();
    dlAbortRef.current = ctrl;
    setDownloading(true);
    setDownloadErr(null);
    try {
      const url = `/api/councils/${encodeURIComponent(council.id)}/attachments/${encodeURIComponent(att.id)}`;
      const res = await fetch(url, { headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}, credentials: 'include', signal: ctrl.signal });
      if (!res.ok) { setDownloadErr(`Download failed (HTTP ${res.status}).`); return; }
      const blob = await res.blob();
      if (ctrl.signal.aborted) return;
      const objUrl = URL.createObjectURL(blob);
      objectUrlsRef.current.add(objUrl);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = att.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      const timer = setTimeout(() => {
        URL.revokeObjectURL(objUrl);
        objectUrlsRef.current.delete(objUrl);
        revokeTimersRef.current.delete(timer);
      }, 1000);
      revokeTimersRef.current.add(timer);
    } catch (err) {
      if (!ctrl.signal.aborted) setDownloadErr(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      if (dlAbortRef.current === ctrl) { dlAbortRef.current = null; setDownloading(false); }
    }
  };

  const stepAttachment = (delta: number) => {
    if (attachments.length > 1) onSelectAttachment(attachments[(currentIdx + delta + attachments.length) % attachments.length]!.id);
  };

  return (
    <div className="design-modal-backdrop" role="dialog" aria-modal="true" aria-label={`Evidence preview: ${att.filename}`} onClick={onClose}>
      <div ref={panelRef} tabIndex={-1} className="design-modal-panel" style={{ maxWidth: 980, outline: 'none' }} onClick={(e) => e.stopPropagation()}>
        <div className="design-frame-toolbar" style={{ flexWrap: 'wrap', gap: 10, padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: '1 1 300px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className="pill" style={MONO_PILL}>#{currentIdx + 1}</span>
              <strong style={{ fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.filename}</strong>
              <span className={`pill ${tierLabel === 'Required' ? 'pill-accent' : ''}`}>{tierLabel}</span>
              <span className="pill" style={MONO_PILL}>{formatBytes(att.sizeBytes)}</span>
              {att.pageCount !== undefined && <span className="pill" style={{ fontSize: 11 }}>{att.pageCount} {att.pageCount === 1 ? 'page' : 'pages'}</span>}
              {att.exifStripped && <span className="pill pill-ok" style={{ fontSize: 11 }}>EXIF stripped</span>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--muted)' }}>
              <ShieldAlert size={12} /><span>Untrusted reference data</span><span>·</span><span style={{ fontFamily: 'var(--font-mono)' }}>{att.mimeType}</span>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {isImg && activeImgUri && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setZoomed((z) => !z)} title={zoomed ? 'Fit to frame' : 'Zoom to actual size'}>
                {zoomed ? <ZoomOut size={13} /> : <ZoomIn size={13} />} {zoomed ? 'Fit' : 'Zoom'}
              </button>
            )}
            <button type="button" className="btn btn-sm" disabled={downloading} onClick={() => void handleDownload()}>
              <Download size={13} /> {downloading ? 'Downloading...' : 'Download original'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={onClose} aria-label="Close evidence lightbox" title="Close (Esc)">
              <X size={15} />
            </button>
          </div>
        </div>

        {(status === 'truncated' || status === 'failed') && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', fontSize: 12.5, background: status === 'failed' ? 'var(--danger-bg)' : 'var(--warn-bg)', color: status === 'failed' ? 'var(--danger)' : 'var(--warn)', borderBottom: '1px solid var(--border)' }}>
            <AlertTriangle size={14} />
            <span>{status === 'failed' ? 'Evidence extraction failed for this file. Download the original to inspect locally.' : 'Extracted evidence was truncated to fit context limits. Download the original for full content.'}</span>
          </div>
        )}
        {downloadErr && <div style={{ padding: '6px 14px', fontSize: 12, color: 'var(--danger)', borderBottom: '1px solid var(--border)' }}>{downloadErr}</div>}

        <div style={{ flex: 1, minHeight: 280, maxHeight: '66vh', overflow: 'auto', padding: 16, background: 'var(--surface-subtle)', display: isImg ? 'grid' : 'block', placeItems: isImg ? 'center' : undefined }}>
          {isImg ? (
            activeImgUri ? (
              <img
                src={activeImgUri}
                alt={att.filename}
                onClick={() => setZoomed((z) => !z)}
                style={zoomed ? { maxWidth: 'none', maxHeight: 'none', cursor: 'zoom-out', borderRadius: 6 } : { maxWidth: '100%', maxHeight: '60vh', objectFit: 'contain', cursor: 'zoom-in', borderRadius: 6 }}
              />
            ) : loading ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading image preview...</div>
              : <div style={{ fontSize: 13, color: 'var(--muted)' }}>{previewErr ?? 'Image preview unavailable. Use Download original to view this file.'}</div>
          ) : loading ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading extracted text preview...</div>
            : previewErr ? <div style={{ fontSize: 13, color: 'var(--danger)' }}>{previewErr}</div>
            : boundedText.length > 0 ? (
              <div>
                {att.mimeType === 'application/pdf' && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 8 }}>Showing extracted PDF text preview (safe plain text). Use Download original for native PDF layout.</div>}
                <pre style={PRE_STYLE}>{boundedText}</pre>
                {textTruncated && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 8 }}>Preview capped at {MAX_PREVIEW_CHARS.toLocaleString()} characters. Download original for full file.</div>}
              </div>
            ) : <div style={{ fontSize: 13, color: 'var(--muted)' }}>No extracted text preview available. Use Download original to inspect locally.</div>}
        </div>

        {attachments.length > 1 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderTop: '1px solid var(--border)', background: 'var(--surface)' }}>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => stepAttachment(-1)} aria-label="Previous attachment">
              <ChevronLeft size={14} /> Prev
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto', flex: 1, padding: '2px 0' }}>
              {attachments.map((item, idx) => {
                const thumb = imageUris.get(item.id);
                const selected = item.id === att.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="attach-chip"
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => onSelectAttachment(item.id)}
                    style={{ cursor: 'pointer', flexShrink: 0, borderColor: selected ? 'var(--accent)' : undefined, background: selected ? 'var(--accent-soft)' : undefined }}
                    title={`#${idx + 1} ${item.filename}`}
                  >
                    {isSafeImageUri(thumb) ? <img src={thumb} alt={item.filename} className="attach-chip-thumb" /> : <FileText size={13} />}
                    <span style={{ ...MONO_PILL, fontWeight: 600 }}>#{idx + 1}</span>
                    <span style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.filename}</span>
                  </button>
                );
              })}
            </div>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => stepAttachment(1)} aria-label="Next attachment">
              Next <ChevronRight size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
