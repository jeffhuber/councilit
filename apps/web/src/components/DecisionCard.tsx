import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Council, CouncilStatus } from '@councilit/shared';
import { Download, Image as ImageIcon, Lock } from 'lucide-react';

const CARD_W = 1200;
const CARD_H = 630;
const MAX_EXCERPT_CHARS = 240;
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif";
const SERIF = "Georgia, 'Times New Roman', serif";
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

type StatusTone = 'ok' | 'warn' | 'accent' | 'muted';
interface VendorBadge { key: string; label: string; color: string; }

export interface DecisionCardData {
  title: string;
  recommendation: string;
  statusLabel: string;
  statusTone: StatusTone;
  draftVersion: number | null;
  draftHashShort: string | null;
  vendors: VendorBadge[];
  isBlind: boolean;
  acceptedCatches: number;
  councilId: string;
  dateLabel: string;
}

const TONES: Record<StatusTone, { bg: string; fg: string; stroke: string }> = {
  ok: { bg: '#e8f3ee', fg: '#1e6f4e', stroke: '#b8dccb' },
  warn: { bg: '#fdf2e5', fg: '#b45309', stroke: '#f0cfa3' },
  accent: { bg: '#faeae3', fg: '#c45d35', stroke: '#e8c1b1' },
  muted: { bg: '#f2efe9', fg: '#57534c', stroke: '#d4cec2' },
};

const STATUS_MAP: Record<CouncilStatus, [string, StatusTone]> = {
  accepted: ['Accepted', 'ok'],
  ready_to_accept: ['Ready to Accept', 'ok'],
  round1_blind: ['Blind Round 1', 'accent'],
  synthesizing: ['Synthesizing', 'accent'],
  critiquing: ['Critiquing', 'accent'],
  revising: ['Revising', 'accent'],
  needs_evidence: ['Needs Evidence', 'warn'],
  needs_preference: ['Needs Preference', 'warn'],
  degraded: ['Degraded', 'warn'],
  killed: ['Stopped', 'muted'],
  briefed: ['Briefed', 'muted'],
};

const VENDOR_PRESETS: Array<[RegExp, VendorBadge]> = [
  [/anthropic|claude/, { key: 'anthropic', label: 'Anthropic', color: '#c45d35' }],
  [/openai|gpt|codex/, { key: 'openai', label: 'OpenAI', color: '#2a6f5b' }],
  [/google|gemini|antigravity/, { key: 'google', label: 'Google', color: '#2e5b88' }],
  [/xai|grok/, { key: 'xai', label: 'xAI', color: '#3f3f46' }],
  [/cognition|devin/, { key: 'cognition', label: 'Cognition', color: '#6b4e8e' }],
  [/ollama|local/, { key: 'ollama', label: 'Local Model', color: '#78716c' }],
];

export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const limit = Math.max(1, maxChars - 1);
  const sliced = text.slice(0, limit);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace >= Math.floor(limit * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return `${base.replace(/[,;:\-\s]+$/, '')}\u2026`;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[\s(])__([^_]+)__(?=$|[\s).,!?;:])/g, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?;:])/g, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ').trim();
}

export function extractPrimaryRecommendation(markdown: string): string {
  if (!markdown?.trim()) return '';
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const headingIdx = lines.findIndex((l) => /^#{1,6}\s+primary\s+recommendation\b/i.test(l.trim()));
  const block: string[] = [];
  let inFence = false;

  for (let i = headingIdx >= 0 ? headingIdx + 1 : 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^```/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^#{1,6}\s+/.test(trimmed)) { if (headingIdx >= 0 || block.length > 0) break; continue; }
    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) { if (block.length > 0) break; continue; }
    block.push(trimmed.replace(/^>\s?/, '').replace(/^(?:[-*+]|\d+\.)\s+/, ''));
  }

  const cleaned = stripInlineMarkdown(block.join(' '));
  if (!cleaned) return '';
  const sentences = cleaned.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const bounded = sentences.slice(0, 3).join(' ');
  return truncateText(bounded || cleaned, MAX_EXCERPT_CHARS);
}

function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i].length > maxChars ? truncateText(words[i], maxChars) : words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) { current = candidate; continue; }
    if (current) lines.push(current);
    if (lines.length === maxLines) {
      lines[maxLines - 1] = truncateText(`${lines[maxLines - 1]} ${words.slice(i).join(' ')}`, maxChars);
      return lines;
    }
    current = word;
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

function normalizeVendor(vendor: string): VendorBadge {
  const v = vendor.trim().toLowerCase();
  const hit = VENDOR_PRESETS.find(([re]) => re.test(v));
  if (hit) return hit[1];
  const raw = vendor.trim();
  return { key: v || 'model', label: raw ? truncateText(raw.replace(/^./, (c) => c.toUpperCase()), 16) : 'Model', color: '#57534c' };
}

function collectSafeVendors(council: Council, isBlind: boolean, draftChairSeatId?: string | null): VendorBadge[] {
  if (isBlind) return [];
  const sealedSeats = new Set(council.contributions.filter((c) => c.sealed && !c.stale).map((c) => c.seatId));
  const seen = new Map<string, VendorBadge>();
  const add = (raw?: string) => {
    if (!raw?.trim()) return;
    const badge = normalizeVendor(raw);
    if (!seen.has(badge.key)) seen.set(badge.key, badge);
  };
  for (const c of council.contributions) {
    if (!c.sealed && !c.stale && c.kind !== 'system' && c.kind !== 'owner_steer' && !sealedSeats.has(c.seatId)) add(c.vendor);
  }
  if (seen.size === 0) {
    for (const s of council.seats) if (!sealedSeats.has(s.seatId)) add(s.vendor);
  } else if (draftChairSeatId) {
    const chair = council.seats.find((s) => s.seatId === draftChairSeatId);
    if (chair && !sealedSeats.has(chair.seatId)) add(chair.vendor);
  }
  return Array.from(seen.values());
}

export function extractDecisionCardData(council: Council): DecisionCardData {
  const isBlind = council.status === 'round1_blind' || council.contributions.some((c) => c.sealed && !c.stale);
  const currentDrafts = council.drafts.filter((d) => d.briefRevision === council.briefRevision);
  const latestDraft = !isBlind && currentDrafts.length > 0 ? currentDrafts[currentDrafts.length - 1] : null;
  const recommendation = latestDraft
    ? extractPrimaryRecommendation(latestDraft.markdown) || 'Synthesized recommendation ready for review.'
    : isBlind
      ? 'Models are thinking independently to prevent anchoring before synthesis.'
      : 'Deliberation in progress — awaiting synthesized recommendation.';
  const [statusLabel, statusTone] = STATUS_MAP[council.status] ?? ['Briefed', 'muted'];
  const vendors = collectSafeVendors(council, isBlind, latestDraft?.chairSeatId);
  const acceptedCatches = isBlind ? 0 : council.findings.filter((f) => f.briefRevision === council.briefRevision && (f.severity === 'P0' || f.severity === 'P1') && f.status === 'accepted').length;
  const iso = council.accepted?.acceptedAt ?? latestDraft?.createdAt ?? council.updatedAt ?? council.createdAt;
  return {
    title: council.title?.trim() || 'Untitled Decision',
    recommendation,
    statusLabel,
    statusTone,
    draftVersion: latestDraft ? latestDraft.version : null,
    draftHashShort: latestDraft?.draftHash ? latestDraft.draftHash.slice(0, 8) : null,
    vendors,
    isBlind,
    acceptedCatches,
    councilId: council.id,
    dateLabel: iso && !Number.isNaN(Date.parse(iso)) ? iso.slice(0, 10) : '',
  };
}

export function buildDecisionCardSvg(council: Council): string {
  if (council.dataClass === 'confidential') return '';
  const d = extractDecisionCardData(council);
  const tone = TONES[d.statusTone];
  const badgeW = Math.max(120, d.statusLabel.length * 9 + 36);
  const badgeX = 1128 - badgeW;

  const titleSvg = wrapLines(d.title, 42, 2)
    .map((l, i) => `<text x="72" y="${156 + i * 52}" font-family="${SERIF}" font-size="42" font-weight="700" fill="#1a1917">${escapeXml(l)}</text>`)
    .join('\n  ');
  const excerptSvg = wrapLines(d.recommendation, 72, 4)
    .map((l, i) => `<text x="72" y="${312 + i * 36}" font-family="${SANS}" font-size="23" fill="#3f3b35">${escapeXml(l)}</text>`)
    .join('\n  ');

  const vendorParts: string[] = [];
  if (d.isBlind || d.vendors.length === 0) {
    const label = d.isBlind ? 'Models Thinking Independently' : 'Multi-Model Council';
    vendorParts.push('<circle cx="80" cy="506" r="5" fill="#c45d35" />', `<text x="94" y="512" font-family="${SANS}" font-size="16" font-weight="600" fill="#57534c">${escapeXml(label)}</text>`);
  } else {
    let x = 72;
    let shown = 0;
    for (const v of d.vendors) {
      const itemW = 42 + v.label.length * 9;
      if (shown > 0 && (shown >= 4 || x + itemW > 690)) break;
      vendorParts.push(`<circle cx="${x + 6}" cy="506" r="5" fill="${escapeXml(v.color)}" />`, `<text x="${x + 18}" y="512" font-family="${SANS}" font-size="16" font-weight="600" fill="#1a1917">${escapeXml(v.label)}</text>`);
      x += itemW;
      shown += 1;
    }
    if (d.vendors.length > shown) {
      vendorParts.push(`<text x="${x}" y="512" font-family="${SANS}" font-size="15" font-weight="600" fill="#847e75">${escapeXml(`+${d.vendors.length - shown} more`)}</text>`);
    }
  }

  const metaParts: string[] = [];
  if (d.draftVersion !== null) metaParts.push(`Draft v${d.draftVersion}${d.draftHashShort ? ` · #${d.draftHashShort}` : ''}`);
  if (!d.isBlind) metaParts.push(d.acceptedCatches === 1 ? '1 P0/P1 catch accepted' : `${d.acceptedCatches} P0/P1 catches accepted`);
  const footerRight = [d.councilId, d.dateLabel].filter(Boolean).join(' · ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}" role="img" aria-label="${escapeXml(d.title)}">
  <rect width="${CARD_W}" height="${CARD_H}" fill="#f8f7f4" />
  <rect x="24" y="24" width="1152" height="582" rx="16" fill="#ffffff" stroke="#e5e0d7" stroke-width="1.5" />
  <rect x="24" y="24" width="1152" height="6" rx="3" fill="#c45d35" />
  <text x="72" y="88" font-family="${SANS}" font-size="13" font-weight="700" letter-spacing="2" fill="#c45d35">COUNCIL IT · DECISION CARD</text>
  <rect x="${badgeX}" y="66" width="${badgeW}" height="32" rx="16" fill="${tone.bg}" stroke="${tone.stroke}" stroke-width="1" />
  <text x="${badgeX + Math.round(badgeW / 2)}" y="87" text-anchor="middle" font-family="${SANS}" font-size="14" font-weight="600" fill="${tone.fg}">${escapeXml(d.statusLabel)}</text>
  ${titleSvg}
  <line x1="72" y1="238" x2="144" y2="238" stroke="#c45d35" stroke-width="3" stroke-linecap="round" />
  <text x="72" y="272" font-family="${SANS}" font-size="12.5" font-weight="700" letter-spacing="1.6" fill="#847e75">PRIMARY RECOMMENDATION</text>
  ${excerptSvg}
  <line x1="72" y1="468" x2="1128" y2="468" stroke="#e5e0d7" stroke-width="1" />
  ${vendorParts.join('\n  ')}
  <text x="1128" y="512" text-anchor="end" font-family="${MONO}" font-size="14" fill="#57534c">${escapeXml(metaParts.join('   |   '))}</text>
  <text x="72" y="568" font-family="${SERIF}" font-size="20" font-weight="700" fill="#1a1917">councilit.ai</text>
  <text x="188" y="568" font-family="${SANS}" font-size="14" fill="#847e75">Multi-Model Deliberation</text>
  <text x="1128" y="568" text-anchor="end" font-family="${MONO}" font-size="13.5" fill="#847e75">${escapeXml(footerRight)}</text>
</svg>`;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function renderSvgToPngBlob(svg: string): Promise<Blob> {
  // Use a data: URI (allowed by Hub CSP img-src 'self' data:) rather than a blob: image URL.
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.decoding = 'async';
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Unable to rasterize SVG into PNG.'));
    el.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D export is unavailable in this browser. Try Download SVG instead.');
  ctx.fillStyle = '#f8f7f4';
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.drawImage(img, 0, 0, CARD_W, CARD_H);
  const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!pngBlob) throw new Error('PNG encoding is unavailable in this browser. Try Download SVG instead.');
  return pngBlob;
}

export function DecisionCardPreview({ council }: { council: Council }) {
  const [busy, setBusy] = useState<'svg' | 'png' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const data = useMemo(() => extractDecisionCardData(council), [council]);
  if (council.dataClass === 'confidential') return null;

  const tone = TONES[data.statusTone];
  const safeSlug = council.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'council';

  const handleExport = async (format: 'svg' | 'png') => {
    setBusy(format);
    setExportError(null);
    try {
      const svg = buildDecisionCardSvg(council);
      if (!svg) throw new Error('Decision Card export is disabled for confidential councils.');
      const blob = format === 'svg' ? new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }) : await renderSvgToPngBlob(svg);
      triggerDownload(blob, `decision-card-${safeSlug}.${format}`);
    } catch (err) {
      if (mountedRef.current) setExportError(err instanceof Error ? err.message : `Unable to export ${format.toUpperCase()}.`);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Visual Decision Card (1200×630)</div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void handleExport('svg')}><Download size={12} /> {busy === 'svg' ? 'Exporting...' : 'Download SVG'}</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={() => void handleExport('png')}><ImageIcon size={12} /> {busy === 'png' ? 'Rendering...' : 'Download PNG'}</button>
        </div>
      </div>
      <div data-testid="decision-card-preview" style={{ background: '#f8f7f4', border: '1px solid #e5e0d7', borderTop: '3px solid #c45d35', borderRadius: 10, padding: '14px 16px', color: '#1a1917', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.1em', color: '#c45d35' }}>COUNCIL IT · DECISION CARD</span>
          <span style={{ fontSize: 10.5, fontWeight: 600, padding: '2px 8px', borderRadius: 999, background: tone.bg, color: tone.fg, border: `1px solid ${tone.stroke}` }}>{data.statusLabel}</span>
        </div>
        <div style={{ fontFamily: SERIF, fontSize: 17, fontWeight: 700, lineHeight: 1.25 }}>{data.title}</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.45, color: '#3f3b35' }}>{data.recommendation}</div>
        <div style={{ borderTop: '1px solid #e5e0d7', paddingTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 11 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {data.isBlind ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#57534c', fontWeight: 600 }}><Lock size={11} /> Models Thinking Independently</span>
            ) : data.vendors.length === 0 ? (
              <span style={{ color: '#57534c', fontWeight: 600 }}>Multi-Model Council</span>
            ) : (
              <>
                {data.vendors.slice(0, 4).map((v) => (
                  <span key={v.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 600 }}>
                    <span style={{ width: 7, height: 7, borderRadius: 999, background: v.color, display: 'inline-block' }} />{v.label}
                  </span>
                ))}
                {data.vendors.length > 4 && <span style={{ color: '#847e75', fontWeight: 600 }}>+{data.vendors.length - 4} more</span>}
              </>
            )}
          </div>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: '#57534c' }}>
            {data.draftVersion !== null ? `Draft v${data.draftVersion}${data.draftHashShort ? ` · #${data.draftHashShort}` : ''}` : 'In Progress'}
            {!data.isBlind ? ` · ${data.acceptedCatches} P0/P1` : ''}
          </div>
        </div>
      </div>
      {exportError && <div role="alert" style={{ fontSize: 12, color: 'var(--warn)' }}>{exportError}</div>}
    </div>
  );
}
