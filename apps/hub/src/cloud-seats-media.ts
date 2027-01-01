import {
  buildEvidenceManifest,
  normalizeVendor,
  resolveAttachmentTier,
  type Council,
  type EvidenceManifest,
  type HostedProviderSource,
} from '@councilit/shared';
import { getPdfPageCount, isVisionImageMime, type StoredAttachmentFile } from './attachments.js';
import type { SeatEvidenceDeliveryRecord } from './cloud-seats-schemas.js';
import { buildVisionContactSheet, fitVisionImageMaxDim } from './image-normalize.js';
import type { NativeDocumentPart, VisionImagePart } from './providers/types.js';
import type { CouncilStore } from './store.js';

export interface TextEvidencePart {
  id: string;
  filename: string;
  mimeType: string;
  trustLevel: 'untrusted_attachment_data';
  text: string;
}

export interface LoadedSeatAttachments {
  images: VisionImagePart[];
  documents: NativeDocumentPart[];
  textEvidence: TextEvidencePart[];
  manifest: EvidenceManifest;
  delivery: SeatEvidenceDeliveryRecord;
}

export interface LoadAttachmentsForSeatParams {
  store: Pick<CouncilStore, 'listAttachmentFiles'>;
  council: Council;
  seatId: string;
  vendor: string;
  source?: HostedProviderSource | null;
  cachedFiles?: StoredAttachmentFile[];
}

export const MAX_CONTACT_SHEETS = 4;
export const MAX_TOTAL_TEXT_EVIDENCE_CHARS = 1_200_000;
export const ANTHROPIC_MANY_IMAGE_THRESHOLD = 20;
export const ANTHROPIC_MANY_IMAGE_MAX_DIM_PX = 1960;
export const SEAT_COMPACT_IMAGE_MAX_DIM_PX = 1280;
export const CONTACT_SHEET_RESERVE_BYTES = 1_200_000;
export const PROVIDER_MAX_DIRECT_IMAGES: Record<string, number> = { anthropic: 100, openai: 50, google: 100, xai: 20 };
export const PROVIDER_MAX_MEDIA_BYTES: Record<string, number> = {
  anthropic: 22 * 1024 * 1024, // <= 30 MB after base64 expansion (< 32 MB API request cap)
  openai: 22 * 1024 * 1024,
  google: 14 * 1024 * 1024, // <= 19 MB after base64 expansion (< 20 MB inlineData cap)
  xai: 14 * 1024 * 1024, // <= 18.7 MB after base64 expansion (< 20 MB JSON payload cap)
};
export const PROVIDER_MAX_PDF_PAGES: Record<string, number> = { anthropic: 100, openai: 100, google: 1000, xai: 100 };

export async function loadAttachmentsForSeat(params: LoadAttachmentsForSeatParams): Promise<LoadedSeatAttachments> {
  const { store, council, seatId, vendor, source, cachedFiles } = params;
  const manifest = buildEvidenceManifest(council, seatId);
  const metas = council.attachments ?? [];
  const delivery: SeatEvidenceDeliveryRecord = {
    manifestRevision: manifest.evidenceRevision,
    deliveredDirectly: [],
    deliveredViaContactSheet: [],
    deliveredAsExtractedText: [],
    omitted: [],
    omittedByBudget: [],
    omittedUnsupported: [],
  };
  if (metas.length === 0) return { images: [], documents: [], textEvidence: [], manifest, delivery };
  const normVendor = normalizeVendor(vendor);
  const supportsNativePdf = source !== 'vercel_ai_gateway' && !(normVendor === 'xai' && source === 'direct');
  const maxDirectImages = PROVIDER_MAX_DIRECT_IMAGES[normVendor] ?? 50;
  const maxMediaBytes = PROVIDER_MAX_MEDIA_BYTES[normVendor] ?? 22 * 1024 * 1024;
  const maxPdfPages = PROVIDER_MAX_PDF_PAGES[normVendor] ?? 100;
  const files = cachedFiles ?? (await store.listAttachmentFiles(council.id));
  const byId = new Map(files.map((f) => [f.id, f]));
  const visible = metas
    .map((meta, idx) => ({ meta, idx }))
    .filter(({ meta }) => !meta.restrictedSeats || meta.restrictedSeats.includes(seatId));
  // Prioritize required evidence before supporting evidence when budgeting vision/text slots.
  const prioritized = [
    ...visible.filter(({ meta }) => resolveAttachmentTier(meta) === 'required'),
    ...visible.filter(({ meta }) => resolveAttachmentTier(meta) === 'supporting'),
  ];
  let rawVisibleMediaBytes = 0;
  let visibleImageCount = 0;
  let requiredImageCount = 0;
  for (const { meta } of prioritized) {
    const f = byId.get(meta.id);
    if (!f || f.workspaceId !== council.workspaceId) continue;
    if (isVisionImageMime(f.mimeType)) {
      visibleImageCount += 1;
      if (resolveAttachmentTier(meta) === 'required') requiredImageCount += 1;
      rawVisibleMediaBytes += f.dataBytes.length;
    } else if (f.mimeType === 'application/pdf' && supportsNativePdf && meta.piiScreened === true && (meta.pageImagePaths?.length ?? 0) === 0) {
      rawVisibleMediaBytes += f.dataBytes.length;
    }
  }
  const compactImagesForBudget = rawVisibleMediaBytes > maxMediaBytes;
  const sheetReserveBytes = compactImagesForBudget || visibleImageCount > maxDirectImages
    ? Math.min(CONTACT_SHEET_RESERVE_BYTES, Math.floor(maxMediaBytes * 0.15))
    : 0;
  const directImageSlots =
    visibleImageCount > maxDirectImages
      ? Math.max(1, maxDirectImages - Math.min(MAX_CONTACT_SHEETS, Math.ceil((visibleImageCount - maxDirectImages) / 3)))
      : maxDirectImages;
  let remainingVisibleImages = visibleImageCount;
  let remainingRequiredImages = requiredImageCount;
  const images: VisionImagePart[] = [];
  const documents: NativeDocumentPart[] = [];
  const overflowImages: Array<{ id: string; filename: string; mimeType: VisionImagePart['mimeType']; bytes: Buffer }> = [];
  const textEvidence: TextEvidencePart[] = [];
  let totalTextChars = 0;
  let totalMediaBytes = 0;
  let totalInlinePdfPages = 0;

  for (const { meta, idx } of prioritized) {
    const file = byId.get(meta.id);
    if (!file || file.workspaceId !== council.workspaceId) {
      delivery.omitted.push(meta.id);
      delivery.omittedUnsupported!.push(meta.id);
      continue;
    }
    const index = meta.restrictedSeats ? undefined : idx + 1;
    if (isVisionImageMime(file.mimeType)) {
      const isRequiredImg = resolveAttachmentTier(meta) === 'required';
      remainingVisibleImages = Math.max(0, remainingVisibleImages - 1);
      if (isRequiredImg) remainingRequiredImages = Math.max(0, remainingRequiredImages - 1);
      let imgBytes = file.dataBytes;
      let imgMime: VisionImagePart['mimeType'] = file.mimeType;
      if (compactImagesForBudget) {
        const compacted = await fitVisionImageMaxDim(file.dataBytes, file.mimeType, SEAT_COMPACT_IMAGE_MAX_DIM_PX);
        if (compacted.buffer.length < file.dataBytes.length) {
          imgBytes = compacted.buffer;
          imgMime = compacted.mimeType;
        }
      }
      // Never displace a required image to reserve contact-sheet room for supporting images.
      const needReserveForPeers = isRequiredImg ? remainingRequiredImages > 0 : remainingVisibleImages > 0;
      const effectiveImageCap = needReserveForPeers && sheetReserveBytes > 0 ? Math.max(0, maxMediaBytes - sheetReserveBytes) : maxMediaBytes;
      const effectiveSlots = isRequiredImg && requiredImageCount <= maxDirectImages ? maxDirectImages : directImageSlots;
      if (images.length < effectiveSlots && totalMediaBytes + imgBytes.length <= effectiveImageCap) {
        images.push({ index, id: file.id, filename: file.filename, mimeType: imgMime, base64: imgBytes.toString('base64') });
        totalMediaBytes += imgBytes.length;
        delivery.deliveredDirectly.push(file.id);
      } else {
        overflowImages.push({ id: file.id, filename: file.filename, mimeType: imgMime, bytes: imgBytes });
      }
    } else if (file.mimeType === 'application/pdf') {
      // Always verify exact PDF page count via pdfinfo and require piiScreened=true (prevents legacy/unacknowledged PDFs from bypassing native PII checks).
      const verifiedPages = meta.piiScreened === true ? await getPdfPageCount(file.dataBytes) : undefined;
      const truncatedText =
        meta.evidenceStatus === 'truncated' || /truncated at \d+ (?:chars|pages)\]$/.test(file.extractedText ?? '');
      const canSendNativePdf =
        supportsNativePdf &&
        verifiedPages !== undefined &&
        (meta.pageImagePaths?.length ?? 0) === 0 &&
        totalMediaBytes + file.dataBytes.length <= maxMediaBytes &&
        totalInlinePdfPages + verifiedPages <= maxPdfPages;
      if (canSendNativePdf) {
        documents.push({
          id: file.id,
          filename: file.filename,
          mimeType: 'application/pdf',
          base64: file.dataBytes.toString('base64'),
          sizeBytes: file.dataBytes.length,
          pageCount: verifiedPages,
          ...(file.extractedText ? { extractedChars: file.extractedText.length } : {}),
          ...(truncatedText ? { truncatedText: true } : {}),
        });
        totalMediaBytes += file.dataBytes.length;
        totalInlinePdfPages += verifiedPages;
        delivery.deliveredDirectly.push(file.id);
      } else if (file.extractedText && totalTextChars + file.extractedText.length <= MAX_TOTAL_TEXT_EVIDENCE_CHARS) {
        textEvidence.push({ id: file.id, filename: file.filename, mimeType: file.mimeType, trustLevel: 'untrusted_attachment_data', text: file.extractedText });
        totalTextChars += file.extractedText.length;
        const isCompleteRealPdfText =
          !truncatedText &&
          (meta.pageImagePaths?.length ?? 0) === 0 &&
          meta.evidenceStatus !== 'failed' &&
          !/^\[(?:Scanned PDF|PDF has no extractable text)/i.test(file.extractedText.trim());
        if (isCompleteRealPdfText) {
          delivery.deliveredAsExtractedText!.push(file.id);
        } else {
          // Keep scanned-PDF placeholders and truncated PDF text fallbacks in omitted so missing content stays visible.
          delivery.omitted.push(file.id);
          delivery.omittedByBudget!.push(file.id);
        }
      } else {
        delivery.omitted.push(file.id);
        if (file.extractedText || verifiedPages !== undefined) {
          delivery.omittedByBudget!.push(file.id);
        } else {
          delivery.omittedUnsupported!.push(file.id);
        }
      }
    } else if (file.extractedText) {
      if (totalTextChars + file.extractedText.length <= MAX_TOTAL_TEXT_EVIDENCE_CHARS) {
        textEvidence.push({ id: file.id, filename: file.filename, mimeType: file.mimeType, trustLevel: 'untrusted_attachment_data', text: file.extractedText });
        totalTextChars += file.extractedText.length;
        delivery.deliveredDirectly.push(file.id);
      } else {
        delivery.omitted.push(file.id);
        delivery.omittedByBudget!.push(file.id);
      }
    } else {
      delivery.omitted.push(file.id);
      delivery.omittedUnsupported!.push(file.id);
    }
  }

  if (overflowImages.length > 0) {
    let sheetIdx = 0;
    for (let i = 0; i < overflowImages.length; i += 4) {
      const chunk = overflowImages.slice(i, i + 4);
      if (sheetIdx < MAX_CONTACT_SHEETS && images.length < maxDirectImages) {
        sheetIdx += 1;
        const sheet = await buildVisionContactSheet(chunk, sheetIdx);
        if (sheet && totalMediaBytes + sheet.buffer.length <= maxMediaBytes) {
          totalMediaBytes += sheet.buffer.length;
          const coveredSet = new Set(sheet.coveredIds);
          const coveredTiles = chunk.filter((c) => coveredSet.has(c.id));
          images.push({
            id: `sheet_${sheetIdx}`,
            filename: `${sheet.filename} (${coveredTiles.map((c) => `${c.id}:${c.filename}`).join(', ')})`,
            mimeType: 'image/jpeg',
            base64: sheet.buffer.toString('base64'),
          });
          delivery.deliveredViaContactSheet.push(...sheet.coveredIds);
          for (const c of chunk) {
            if (!coveredSet.has(c.id)) {
              delivery.omitted.push(c.id);
              delivery.omittedUnsupported!.push(c.id);
            }
          }
          continue;
        }
      }
      for (const c of chunk) {
        delivery.omitted.push(c.id);
        delivery.omittedByBudget!.push(c.id);
      }
    }
  }
  // Anthropic enforces a strict 2000px per-image max edge when images + PDF pages exceed 20.
  // Fit oversized images on the fly for Anthropic only; omit if fitting fails or exceeds byte budget so the seat does not fail HTTP 400.
  if (normVendor === 'anthropic' && images.length + totalInlinePdfPages > ANTHROPIC_MANY_IMAGE_THRESHOLD) {
    const fittedImages: VisionImagePart[] = [];
    for (const img of images) {
      if (img.id.startsWith('sheet_')) {
        fittedImages.push(img);
        continue;
      }
      const curBytes = Buffer.from(img.base64, 'base64');
      const fitted = await fitVisionImageMaxDim(curBytes, img.mimeType, ANTHROPIC_MANY_IMAGE_MAX_DIM_PX);
      const byteDelta = fitted.buffer.length - curBytes.length;
      if (!fitted.fitsWithinMaxDim || totalMediaBytes + byteDelta > maxMediaBytes) {
        totalMediaBytes = Math.max(0, totalMediaBytes - curBytes.length);
        delivery.deliveredDirectly = delivery.deliveredDirectly.filter((id) => id !== img.id);
        delivery.omitted.push(img.id);
        delivery.omittedByBudget!.push(img.id);
        continue;
      }
      totalMediaBytes += byteDelta;
      fittedImages.push(fitted.resized ? { ...img, mimeType: fitted.mimeType, base64: fitted.buffer.toString('base64') } : img);
    }
    images.length = 0;
    images.push(...fittedImages);
  }
  return { images, documents, textEvidence, manifest, delivery };
}
