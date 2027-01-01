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
