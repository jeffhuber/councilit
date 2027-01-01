import type { AllowedAttachmentMime } from '@councilit/shared';

export const MAX_ATTACHMENTS_PER_COUNCIL = 200;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_COUNCIL_ATTACHMENTS_BYTES = 250 * 1024 * 1024;
export const VIDEO_MIME_SET = new Set<string>(['video/mp4', 'video/webm', 'video/quicktime']);
export const VISION_MIME_SET = new Set<string>(['image/jpeg', 'image/png', 'image/webp']);
export const ALLOWED_MIME_SET = new Set<string>([
  'image/jpeg', 'image/png', 'image/webp', 'application/pdf',
  'text/html', 'text/plain', 'text/markdown', 'text/css', 'text/csv', 'text/tab-separated-values',
  'text/xml', 'application/xml', 'text/yaml', 'application/x-yaml', 'application/rtf',
  'application/json', 'image/svg+xml',
]);

export interface PendingAttachment {
  filename: string;
  mimeType: AllowedAttachmentMime;
  contentBase64: string;
  sizeBytes: number;
  previewUrl?: string;
}

export function inferVideoMime(file: File): 'video/mp4' | 'video/webm' | 'video/quicktime' | null {
  if (VIDEO_MIME_SET.has(file.type)) return file.type as 'video/mp4' | 'video/webm' | 'video/quicktime';
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov') return 'video/quicktime';
  return null;
}

export function inferMime(file: File): AllowedAttachmentMime | null {
  if (ALLOWED_MIME_SET.has(file.type)) return file.type as AllowedAttachmentMime;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const byExt: Record<string, AllowedAttachmentMime> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf',
    html: 'text/html', htm: 'text/html', svg: 'image/svg+xml', md: 'text/markdown', markdown: 'text/markdown',
    txt: 'text/plain', css: 'text/css', json: 'application/json', csv: 'text/csv', tsv: 'text/tab-separated-values',
    xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', rtf: 'application/rtf',
    ts: 'text/plain', tsx: 'text/plain', js: 'text/plain', jsx: 'text/plain', py: 'text/plain',
    go: 'text/plain', rs: 'text/plain', sql: 'text/plain', sh: 'text/plain', toml: 'text/plain', log: 'text/plain',
  };
  return byExt[ext] ?? null;
}

export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = typeof reader.result === 'string' ? reader.result : '';
      const idx = s.indexOf(',');
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export async function prepareBrowserFile(file: File): Promise<PendingAttachment> {
  const mimeType = inferMime(file);
  if (!mimeType) throw new Error(`Unsupported file type '${file.name}'. Use PDF, JPG, PNG, WebP, HTML, SVG, MD, CSS, JSON, or TXT.`);
  let blob: Blob = file;
  let finalMime: AllowedAttachmentMime = mimeType;
  let finalName = file.name;
  if (VISION_MIME_SET.has(mimeType) && file.size > 3_500_000) {
    const rawB64 = await readFileAsBase64(file);
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('Invalid image'));
      img.src = `data:${mimeType};base64,${rawB64}`;
    });
    const maxDim = 3200;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
    const targetMime: AllowedAttachmentMime = mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    const resized = await new Promise<Blob | null>((res) => canvas.toBlob(res, targetMime, 0.88));
    if (resized && resized.size < file.size) {
      blob = resized;
      finalMime = targetMime;
      if (targetMime === 'image/jpeg' && !/\.jpe?g$/i.test(finalName)) {
        finalName = finalName.replace(/\.[^.]+$/, '.jpg');
      }
    }
  }
  if (blob.size > MAX_ATTACHMENT_BYTES) throw new Error(`'${finalName}' exceeds the 50 MB per-file limit.`);
  const contentBase64 = await readFileAsBase64(blob);
  const previewUrl = VISION_MIME_SET.has(finalMime) ? `data:${finalMime};base64,${contentBase64}` : undefined;
  return { filename: finalName, mimeType: finalMime, contentBase64, sizeBytes: blob.size, previewUrl };
}

export function deriveDecisionTitle(problem: string): string {
  const firstLine = problem.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const firstSentence = firstLine.split(/(?<=[.!?])\s+/)[0]?.trim() ?? firstLine;
  const candidate = (firstSentence || firstLine).trim();
  if (candidate.length < 3) return 'New Decision';
  return candidate.length <= 72 ? candidate : `${candidate.slice(0, 69).trimEnd()}...`;
}
