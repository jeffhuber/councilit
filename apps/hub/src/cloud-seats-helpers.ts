import { randomUUID } from 'node:crypto';
import {
  UNKNOWN_MODEL_CEILING_RATE,
  VENDOR_CEILING_FLOORS,
  WEB_SEARCH_FEES_USD,
  XAI_CEILING_FLOOR,
  normalizeVendor,
  resolveModelRate,
  type Council,
  type FindingInput,
} from '@councilit/shared';
import { stripAnthropicCiteTags } from './providers/anthropic.js';
import type { NativeDocumentPart } from './providers/types.js';

export const MAX_OUTPUT_TOKENS = 1600;
export const VISION_IMAGE_TOKEN_ESTIMATE = 4096;

export function estimateDocumentsTokens(documents: NativeDocumentPart[] = []): number {
  return documents.reduce((sum, doc) => {
    const pages = Math.max(1, doc.pageCount ?? 1);
    return sum + (doc.truncatedText ? Math.max(pages * 16_384, doc.extractedChars ?? 0) : pages * VISION_IMAGE_TOKEN_ESTIMATE + (doc.extractedChars ?? 0));
  }, 0);
}

export function estimateMaxCallCostUsd(
  vendor: string,
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
  maxOutputTokens = MAX_OUTPUT_TOKENS,
  imageCount = 0,
  useWebSearch = false,
  thorough = false,
  documents: NativeDocumentPart[] = [],
): number {
  const rate = resolveModelRate(modelId);
  const normVendor = normalizeVendor(vendor);
  const floor =
    normVendor === 'anthropic' || normVendor === 'openai' || normVendor === 'google'
      ? VENDOR_CEILING_FLOORS[normVendor]
      : normVendor === 'xai'
        ? XAI_CEILING_FLOOR
        : UNKNOWN_MODEL_CEILING_RATE;
  const inUsd = rate.known ? Math.max(rate.inUsd, floor.inUsd) : UNKNOWN_MODEL_CEILING_RATE.inUsd;
  const outUsd = rate.known ? Math.max(rate.outUsd, floor.outUsd) : UNKNOWN_MODEL_CEILING_RATE.outUsd;
  const worstCaseInputTokens =
    systemPrompt.length +
    userPrompt.length +
    imageCount * VISION_IMAGE_TOKEN_ESTIMATE +
    estimateDocumentsTokens(documents) +
    512;
  const googleThinkingTokens =
    normVendor === 'google' ? (thorough ? 4096 : /gemini-2\.5-pro/i.test(modelId) ? 128 : 0) : 0;
  const worstCaseOutputTokens = maxOutputTokens + googleThinkingTokens;
  const searchBuffer = useWebSearch ? (thorough ? WEB_SEARCH_FEES_USD.openaiPerCall * 8 : WEB_SEARCH_FEES_USD.costBufferUsd) : 0;
  return (worstCaseInputTokens * inUsd + worstCaseOutputTokens * outUsd) / 1_000_000 + searchBuffer;
}

export function extractJsonObject(raw: string, stripAnthropicCites = false): Record<string, unknown> | null {
  const finalize = (obj: Record<string, unknown>) => (stripAnthropicCites ? stripAnthropicCiteTags(obj) : obj);
  const trimmed = raw.trim();
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return finalize(direct as Record<string, unknown>);
    }
  } catch {
    // Fall through to fence/brace extraction
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? finalize(parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseProposerJson(
  rawText: string,
  isDesign: boolean,
  stripAnthropicCites = false,
): { ok: true; summary: string; body: string; artifactHtml?: string } | { ok: false; error: string } {
  const parsed = extractJsonObject(rawText, stripAnthropicCites);
  const summary = typeof parsed?.summary === 'string' ? parsed.summary.trim() : '';
  const body = typeof parsed?.body === 'string' ? parsed.body.trim() : '';
  const artifactHtml =
    typeof parsed?.artifactHtml === 'string' && parsed.artifactHtml.trim() ? parsed.artifactHtml.trim() : undefined;
  if (!parsed || !summary || !body || (isDesign && !artifactHtml)) {
    return {
      ok: false,
      error: isDesign
        ? 'Hosted seat returned malformed JSON or omitted required summary/body/artifactHtml; refusing to post.'
        : 'Hosted seat returned malformed JSON; refusing to post.',
    };
  }
  return { ok: true, summary, body, artifactHtml };
}

export function parseCriticJson(
  rawText: string,
  stripAnthropicCites = false,
): { ok: true; summary: string; body: string; signOff: boolean; findings: FindingInput[] } | { ok: false; error: string } {
  const parsed = extractJsonObject(rawText, stripAnthropicCites);
  const summary = typeof parsed?.summary === 'string' ? parsed.summary.trim() : '';
  const body = typeof parsed?.body === 'string' ? parsed.body.trim() : '';
  if (!parsed || !summary || !body || !Array.isArray(parsed.findings)) {
    return { ok: false, error: 'Hosted critic returned malformed JSON; refusing to post.' };
  }
  const findings: FindingInput[] = [];
  for (const rawItem of parsed.findings) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return { ok: false, error: 'Hosted critic returned malformed finding entry; refusing to post.' };
    }
    const f = rawItem as Record<string, unknown>;
    const sev = f.severity;
    const fSummary = typeof f.summary === 'string' ? f.summary.trim() : '';
    const fEvidence = typeof f.evidence === 'string' ? f.evidence.trim() : '';
    const fFix = typeof f.proposedFix === 'string' ? f.proposedFix.trim() : '';
    if ((sev !== 'P0' && sev !== 'P1' && sev !== 'P2') || !fSummary || !fEvidence || !fFix) {
      return { ok: false, error: 'Hosted critic returned incomplete finding; refusing to drop silently.' };
    }
    findings.push({
      severity: sev,
      summary: fSummary,
      evidence: fEvidence,
      proposedFix: fFix,
      citedUrls: Array.isArray(f.citedUrls) ? f.citedUrls.filter((u): u is string => typeof u === 'string') : [],
    });
  }
  return { ok: true, summary, body, signOff: parsed.signOff === true, findings };
}

export function parseClaimDetail(detail: string): { key: string; reserveUsd: number } | null {
  if (!detail.startsWith('hosted_claim:')) return null;
  const idx = detail.indexOf('|reserve=');
  if (idx === -1) return { key: detail, reserveUsd: 0 };
  const key = detail.slice(0, idx);
  const parsed = Number.parseFloat(detail.slice(idx + '|reserve='.length));
  return { key, reserveUsd: Number.isFinite(parsed) && parsed > 0 ? parsed : 0 };
}

export function getOutstandingReservedUsd(council: Council): number {
  const pendingByKey = new Map<string, number[]>();
  for (const t of council.handoffTrace) {
    if (t.detail.startsWith('hosted_release:')) {
      pendingByKey.delete(t.detail.slice('hosted_release:'.length));
      continue;
    }
    if (t.detail.startsWith('hosted_pause_release:')) {
      const key = t.detail.slice('hosted_pause_release:'.length);
      const list = pendingByKey.get(key);
      if (list && list.length > 0) list.shift();
      continue;
    }
    const parsed = parseClaimDetail(t.detail);
    if (parsed) {
      const list = pendingByKey.get(parsed.key) ?? [];
      list.push(parsed.reserveUsd);
      pendingByKey.set(parsed.key, list);
    }
  }
  let total = 0;
  for (const list of pendingByKey.values()) {
    for (const amt of list) total += amt;
  }
  return total;
}

export function isClaimBlocked(council: Council, claimKey: string): boolean {
  let activeClaims = 0;
  for (const t of council.handoffTrace) {
    if (t.detail === `hosted_release:${claimKey}`) return true;
    if (t.detail === `hosted_pause_release:${claimKey}`) {
      activeClaims = Math.max(0, activeClaims - 1);
      continue;
    }
    if (parseClaimDetail(t.detail)?.key === claimKey) {
      activeClaims += 1;
    }
  }
  return activeClaims > 0;
}

export function appendClaimRelease(
  council: Council,
  councilId: string,
  seatId: string,
  claimKey: string,
  retryableOnPause = false,
): void {
  const prefix = retryableOnPause ? 'hosted_pause_release:' : 'hosted_release:';
  const releaseDetail = `${prefix}${claimKey}`;
  if (!retryableOnPause && council.handoffTrace.some((t) => t.detail === releaseDetail)) return;
  council.handoffTrace.push({
    id: `tr_${randomUUID().slice(0, 8)}`,
    councilId,
    seatId,
    round: council.round,
    stage: 'wake_sent',
    detail: releaseDetail,
    createdAt: new Date().toISOString(),
  });
}
