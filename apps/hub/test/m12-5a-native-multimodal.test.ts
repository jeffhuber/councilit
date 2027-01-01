import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getPdfPageCount, parsePdfInfoPageCount } from '../src/attachments.js';
import { callAnthropicProvider } from '../src/providers/anthropic.js';
import { callGatewayProvider } from '../src/providers/gateway.js';
import { callGeminiProvider } from '../src/providers/gemini.js';
import { buildOpenAiResponseFormat, callOpenAiProvider } from '../src/providers/openai.js';

const SAMPLE_IMG = {
  id: 'att_img1',
  filename: 'gate-photo.jpg',
  mimeType: 'image/jpeg' as const,
  base64: Buffer.from('fake-jpeg').toString('base64'),
};
const SAMPLE_PDF = {
  id: 'att_pdf1',
  filename: 'manual-50p.pdf',
  mimeType: 'application/pdf' as const,
  base64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
  sizeBytes: 15,
  pageCount: 50,
};

function baseCtx(fetchImpl: typeof fetch) {
  return {
    apiKey: 'test-key',
    systemPrompt: 'System',
    userPrompt: 'Analyze the 50-page manual and site photo.',
    maxOutputTokens: 1600,
    fallbackInputTokens: 2000,
    images: [SAMPLE_IMG],
    documents: [SAMPLE_PDF],
    useWebSearch: true,
    signal: AbortSignal.timeout(5000),
    fetchImpl,
    stripWebGroundingNote: (p: string) => p,
    estimateFallbackCostUsd: () => 0.01,
  };
}

describe('Milestone 12.5a: Native PDF & Multimodal + Web Search Provider Adapters', () => {
  it('sends native PDF document + image + web_search together to Anthropic', async () => {
    let captured: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      captured = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({
        content: [{ type: 'tool_use', name: 'emit_proposal', input: { summary: 'ok', body: 'ok' } }],
        usage: { input_tokens: 100, output_tokens: 50 },
      }), { status: 200 });
    };
    await callAnthropicProvider({
      ...baseCtx(fetchImpl),
      modelId: 'claude-sonnet-4-6',
      tool: { name: 'emit_proposal', description: 'test', input_schema: { type: 'object', properties: {}, required: [] } },
    });
    const content = ((captured.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!).content;
    expect(content.some((b) => b.type === 'document')).toBe(true);
    expect(content.some((b) => b.type === 'image')).toBe(true);
    expect((captured.tools as Array<{ type?: string }>).some((t) => t.type === 'web_search_20250305')).toBe(true);
  });

  it('routes OpenAI multimodal (PDF + image + web search) through /v1/responses without disabling search', async () => {
    let capturedUrl = '';
    let captured: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (url, init) => {
      capturedUrl = String(url);
      captured = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({
        status: 'completed',
        output_text: '{"summary":"ok","body":"ok"}',
        output: [{ type: 'web_search_call' }],
        usage: { input_tokens: 120, output_tokens: 60 },
      }), { status: 200 });
    };
    await callOpenAiProvider({
      ...baseCtx(fetchImpl),
      modelId: 'gpt-5.4-mini',
      responseFormat: buildOpenAiResponseFormat('proposer', false),
    });
    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
    expect((captured.tools as Array<{ type?: string }>).some((t) => t.type === 'web_search_preview')).toBe(true);
    const content = ((captured.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!).content;
    expect(content.some((b) => b.type === 'input_file' && b.filename === 'manual-50p.pdf')).toBe(true);
    expect(content.some((b) => b.type === 'input_image')).toBe(true);
  });

  it('sends native PDF inlineData + image + google_search together to Gemini', async () => {
    let captured: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      captured = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"summary":"ok","body":"ok"}' }] } }],
        usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 40 },
      }), { status: 200 });
    };
    await callGeminiProvider({
      ...baseCtx(fetchImpl),
      modelId: 'gemini-2.5-pro',
      responseSchema: { type: 'OBJECT', properties: {} },
    });
    const parts = ((captured.contents as Array<{ parts: Array<{ inlineData?: { mimeType: string } }> }>)[0]!).parts;
    expect(parts.some((p) => p.inlineData?.mimeType === 'application/pdf')).toBe(true);
    expect(parts.some((p) => p.inlineData?.mimeType === 'image/jpeg')).toBe(true);
    expect(captured.tools).toEqual([{ google_search: {} }]);
  });

  it('sends native PDF file + image + web plugin together via OpenRouter gateway', async () => {
    let captured: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      captured = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"summary":"ok","body":"ok"}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }), { status: 200 });
    };
    await callGatewayProvider('openrouter', 'openai', { ...baseCtx(fetchImpl), modelId: 'gpt-5.4-mini' }, 'proposer', false);
    expect(captured.plugins).toEqual([{ id: 'web', max_results: 3 }]);
    const userMsg = (captured.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>).find((m) => m.role === 'user');
    expect(userMsg?.content.some((b) => b.type === 'file')).toBe(true);
    expect(userMsg?.content.some((b) => b.type === 'image_url')).toBe(true);
  });

  it('getPdfPageCount resists oversized or spoofed PDF Info metadata', async () => {
    expect(parsePdfInfoPageCount(`Title: fake\nPages: 1\nTagged: no\nPages:           42\nEncrypted: no\n`)).toBe(42);
    const hasPdfInfo = spawnSync('pdfinfo', ['-v'], { stdio: 'ignore' }).status === 0;
    if (!hasPdfInfo) return;
    const pad = 'A'.repeat(10_000);
    const pdf = Buffer.from(
      `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n5 0 obj << /Title (${pad}\nPages: 1) >> endobj\ntrailer << /Root 1 0 R /Info 5 0 R >>\n%%EOF\n`,
      'latin1',
    );
    expect(await getPdfPageCount(pdf)).toBe(2);
  });
});
