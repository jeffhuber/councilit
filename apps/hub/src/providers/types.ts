import type { VisionImageMime } from '@councilit/shared';

export interface VisionImagePart {
  index?: number;
  id: string;
  filename: string;
  mimeType: VisionImageMime;
  base64: string;
}

export interface NativeDocumentPart {
  id: string;
  filename: string;
  mimeType: 'application/pdf';
  base64: string;
  sizeBytes: number;
  pageCount?: number;
  extractedChars?: number;
  truncatedText?: boolean;
}

export interface LlmCallResult {
  text: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ProviderCallContext {
  apiKey: string;
  modelId: string;
  systemPrompt: string;
  userPrompt: string;
  maxOutputTokens: number;
  fallbackInputTokens: number;
  images: VisionImagePart[];
  documents?: NativeDocumentPart[];
  useWebSearch: boolean;
  thorough?: boolean;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
  stripWebGroundingNote: (prompt: string) => string;
  estimateFallbackCostUsd: (prompt: string, usedSearch: boolean) => number;
}

export async function readProviderErrorDetail(res: Response, secrets: string[] = []): Promise<string> {
  try {
    let raw = (await res.text()).slice(0, 8192);
    for (const s of secrets) if (s.length >= 6) raw = raw.split(s).join('[REDACTED]');
    const parsed = JSON.parse(raw) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    const parts = [parsed?.error?.code, parsed?.error?.type, parsed?.error?.message]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((s) => s.replace(/\s+/g, ' ').trim());
    if (parts.length > 0) return ` (${parts.join(': ').slice(0, 140)})`;
  } catch {
    // Ignore non-JSON error payloads
  }
  return '';
}
