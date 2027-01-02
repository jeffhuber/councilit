import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_ATTACHMENTS_PER_COUNCIL, MAX_ATTACHMENT_BYTES, MAX_COUNCIL_ATTACHMENTS_BYTES } from '@councilit/shared';

const MAX_RUNNER_ATTACHMENTS = MAX_ATTACHMENTS_PER_COUNCIL;
const MAX_RUNNER_ATTACHMENT_BYTES = MAX_ATTACHMENT_BYTES;
const MAX_RUNNER_TOTAL_BYTES = MAX_COUNCIL_ATTACHMENTS_BYTES;
const MAX_RUNNER_TEXT_EXTRACT_CHARS = 500_000;
const MAX_RUNNER_TOTAL_TEXT_CHARS = 1_200_000;
const MAX_RUNNER_RAW_PDF_BYTES = 20 * 1024 * 1024;
const SAFE_ATTACHMENT_ID_RE = /^att_[a-zA-Z0-9_-]{4,64}$/;
const VISION_MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export interface StagedImageAttachment {
  id: string;
  filename: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  placeholder: string;
  bytes: Buffer;
}

export interface StagedTextAttachment {
  id: string;
  filename: string;
  mimeType: string;
  excerpt: string;
  trustLevel: 'untrusted_attachment_data';
}

export interface StagedDocumentAttachment {
  id: string;
  filename: string;
  mimeType: 'application/pdf';
  bytes: Buffer;
}

export interface StagedAttachments {
  images: StagedImageAttachment[];
  documents?: StagedDocumentAttachment[];
  textEvidence: StagedTextAttachment[];
  omitted?: Array<{ id: string; filename: string; reason: string }>;
}

export class McpAuthError extends Error {
  override readonly name = 'McpAuthError';
}

export function compactAttachmentText(bytes: Buffer, maxChars = MAX_RUNNER_TEXT_EXTRACT_CHARS): string {
  const raw = bytes
    .toString('utf8')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}/gi, '[embedded-image-omitted]')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...[truncated]` : raw;
}

export function buildClaudeVisionStreamInput(
  prompt: string,
  images: StagedImageAttachment[],
  documents: StagedDocumentAttachment[] = [],
): string {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        ...documents.map((doc) => ({
          type: 'document' as const,
          title: doc.filename,
          source: {
            type: 'base64' as const,
            media_type: 'application/pdf' as const,
            data: doc.bytes.toString('base64'),
          },
        })),
        ...images.map((img) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: img.mimeType,
            data: img.bytes.toString('base64'),
          },
        })),
        { type: 'text' as const, text: prompt },
      ],
    },
  })}\n`;
}

export function parseClaudeStreamJsonResult(stdout: string): string {
  let finalResult: string | null = null;
  const assistantParts: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const evt = JSON.parse(line) as {
        type?: unknown;
        result?: unknown;
        message?: { content?: Array<{ type?: unknown; text?: unknown }> };
      };
      if (evt.type === 'result' && typeof evt.result === 'string') {
        finalResult = evt.result;
      } else if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
        for (const block of evt.message.content) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            assistantParts.push(block.text);
          }
        }
      }
    } catch {
      // Ignore non-JSON log lines
    }
  }
  if (finalResult !== null) return finalResult;
  if (assistantParts.length > 0) return assistantParts.join('\n');
  return stdout;
}

export function stageImageAttachments(
  isolatedCwd: string,
  images: StagedImageAttachment[],
): Array<{ absPath: string; relPath: string; placeholder: string; filename: string }> {
  if (images.length === 0) return [];
  const attDir = join(isolatedCwd, 'attachments');
  mkdirSync(attDir, { recursive: true, mode: 0o700 });
  return images.map((img, idx) => {
    const ext = VISION_MIME_EXT[img.mimeType] ?? 'jpg';
    const safeFile = `image_${idx + 1}.${ext}`;
    const absPath = join(attDir, safeFile);
    writeFileSync(absPath, img.bytes, { mode: 0o600 });
    return { absPath, relPath: `./attachments/${safeFile}`, placeholder: img.placeholder, filename: img.filename };
  });
}

async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    throw new Error(`Attachment exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`Attachment exceeds maximum allowed size (${maxBytes} bytes).`);
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Attachment exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export function stageDocumentAttachments(
  isolatedCwd: string,
  documents: StagedDocumentAttachment[],
): Array<{ absPath: string; relPath: string; filename: string; id: string }> {
  if (documents.length === 0) return [];
  const attDir = join(isolatedCwd, 'attachments');
  mkdirSync(attDir, { recursive: true, mode: 0o700 });
  return documents.map((doc, idx) => {
    const safeFile = `document_${idx + 1}.pdf`;
    const absPath = join(attDir, safeFile);
    writeFileSync(absPath, doc.bytes, { mode: 0o600 });
    return { absPath, relPath: `./attachments/${safeFile}`, filename: doc.filename, id: doc.id };
  });
}

export async function downloadCouncilAttachments(
  token: string,
  councilId: string,
  rawAttachments: unknown,
  fetchImpl: typeof fetch = fetch,
  hubHttpUrl = 'http://localhost:8787',
  preferRawPdf = true,
): Promise<StagedAttachments> {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
    return { images: [], documents: [], textEvidence: [], omitted: [] };
  }
  const images: StagedImageAttachment[] = [];
  const documents: StagedDocumentAttachment[] = [];
  const textEvidence: StagedTextAttachment[] = [];
  const omitted: Array<{ id: string; filename: string; reason: string }> = [];
  let totalBytes = 0;
  let totalTextChars = 0;
  for (const item of rawAttachments.slice(0, MAX_RUNNER_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const filename = typeof rec.filename === 'string' ? rec.filename.trim() : id;
    const mimeType = typeof rec.mimeType === 'string' ? rec.mimeType.trim().toLowerCase() : '';
    const placeholder = typeof rec.placeholder === 'string' && rec.placeholder.trim() ? rec.placeholder.trim() : `attachment:${id}`;
    const sizeBytes = typeof rec.sizeBytes === 'number' && Number.isFinite(rec.sizeBytes) ? rec.sizeBytes : 0;
    if (!SAFE_ATTACHMENT_ID_RE.test(id)) continue;
    // Fail closed: only download raw PDF bytes when the Hub explicitly authorizes raw PDF delivery (never unauthenticated email-intake PDFs) and size fits CLI limits.
    const useRawPdf =
      mimeType === 'application/pdf' &&
      preferRawPdf &&
      rec.allowRawPdf === true &&
      (sizeBytes === 0 || sizeBytes <= MAX_RUNNER_RAW_PDF_BYTES);
    const formatQuery = mimeType === 'application/pdf' && !useRawPdf ? '?format=text' : '';
    const res = await fetchImpl(
      `${hubHttpUrl}/api/councils/${encodeURIComponent(councilId)}/attachments/${encodeURIComponent(id)}${formatQuery}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (res.status === 401 || res.status === 403) {
      let errCode = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        errCode = typeof body.error === 'string' ? body.error : '';
      } catch {
        // Ignore non-JSON auth error body
      }
      if (res.status === 401 || errCode !== 'forbidden_attachment') {
        throw new McpAuthError(`Attachment HTTP ${res.status}${errCode ? ` (${errCode})` : ''}`);
      }
      throw new Error(`Attachment '${id}' is restricted for this seat (HTTP 403).`);
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch attachment '${id}' (HTTP ${res.status}).`);
    }
    const remainingBudget = MAX_RUNNER_TOTAL_BYTES - totalBytes;
    const bytes = await readBoundedResponseBytes(res, Math.min(MAX_RUNNER_ATTACHMENT_BYTES, remainingBudget));
    totalBytes += bytes.length;
    if (mimeType === 'image/jpeg' || mimeType === 'image/png' || mimeType === 'image/webp') {
      images.push({ id, filename, mimeType, placeholder, bytes });
    } else if (useRawPdf && bytes.length <= MAX_RUNNER_RAW_PDF_BYTES) {
      documents.push({ id, filename, mimeType: 'application/pdf', bytes });
    } else {
      const remainingText = MAX_RUNNER_TOTAL_TEXT_CHARS - totalTextChars;
      if (remainingText <= 0) {
        omitted.push({ id, filename, reason: `exceeded runner ${MAX_RUNNER_TOTAL_TEXT_CHARS.toLocaleString('en-US')}-char inline text budget` });
        continue;
      }
      const excerpt = compactAttachmentText(bytes, Math.min(MAX_RUNNER_TEXT_EXTRACT_CHARS, remainingText));
      if (excerpt) {
        totalTextChars += excerpt.length;
        textEvidence.push({ id, filename, mimeType, excerpt, trustLevel: 'untrusted_attachment_data' });
      }
    }
  }
  return { images, documents, textEvidence, omitted };
}
