import { estimateTokenCostUsd, WEB_SEARCH_FEES_USD } from '@councilit/shared';
import { readProviderErrorDetail, type LlmCallResult, type ProviderCallContext } from './types.js';

const ANTHROPIC_CITE_TAG_RE = /<cite\s+index="[^"]*">([\s\S]*?)<\/cite>/gi;

export function stripAnthropicCiteTags<T>(value: T): T {
  if (typeof value === 'string') {
    let cur: string = value;
    for (let i = 0; i < 4; i += 1) {
      const next = cur.replace(ANTHROPIC_CITE_TAG_RE, '$1');
      if (next === cur) break;
      cur = next;
    }
    return cur as T;
  }
  if (Array.isArray(value)) return value.map((item) => stripAnthropicCiteTags(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      Object.defineProperty(out, k, {
        value: stripAnthropicCiteTags(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
}

export interface AnthropicToolSpec {
  name: string;
  description: string;
  input_schema: { type: string; properties: Record<string, unknown>; required: string[] };
}

export async function callAnthropicProvider(
  ctx: ProviderCallContext & { tool: AnthropicToolSpec },
): Promise<LlmCallResult> {
  if (!ctx.apiKey) throw new Error('ANTHROPIC_API_KEY not configured');
  const maxSearchUses = ctx.thorough ? 8 : 3;
  const docs = ctx.documents ?? [];
  const postAnthropic = (withSearch: boolean) => {
    const promptText = withSearch ? ctx.userPrompt : ctx.stripWebGroundingNote(ctx.userPrompt);
    const hasMedia = ctx.images.length > 0 || docs.length > 0;
    const body = {
      model: ctx.modelId,
      max_tokens: ctx.maxOutputTokens,
      system: ctx.systemPrompt,
      tools: withSearch ? [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxSearchUses }, ctx.tool] : [ctx.tool],
      tool_choice: withSearch ? { type: 'auto' } : { type: 'tool', name: ctx.tool.name },
      messages: [{
        role: 'user',
        content: hasMedia
          ? [
              ...docs.map((doc) => ({
                type: 'document' as const,
                title: doc.filename,
                source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: doc.base64 },
              })),
              ...ctx.images.map((img) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: img.mimeType, data: img.base64 } })),
              { type: 'text' as const, text: promptText },
            ]
          : promptText,
      }],
    };
    return ctx.fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ctx.apiKey, 'anthropic-version': '2023-06-01' },
      signal: ctx.signal,
      body: JSON.stringify(body),
    });
  };
  let usedSearch = ctx.useWebSearch;
  let res = await postAnthropic(usedSearch);
  if (usedSearch && res.status === 400) {
    const firstErr = await readProviderErrorDetail(res);
    if (/image dimensions exceed|max allowed size for many-image/i.test(firstErr)) {
      throw new Error(`Anthropic HTTP 400${firstErr}`);
    }
    usedSearch = false;
    res = await postAnthropic(false);
  }
  if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}${await readProviderErrorDetail(res)}`);
  const json = (await res.json()) as {
    content?: Array<{ type?: string; name?: string; text?: string; input?: Record<string, unknown> }>;
    usage?: { input_tokens?: number; output_tokens?: number; server_tool_use?: { web_search_requests?: number } };
  };
  const inputTokens = json.usage?.input_tokens ?? ctx.fallbackInputTokens;
  const outputTokens = json.usage?.output_tokens ?? ctx.maxOutputTokens;
  const searchReqs = usedSearch ? Math.max(0, json.usage?.server_tool_use?.web_search_requests ?? maxSearchUses) : 0;
  const searchFeeUsd = usedSearch ? Math.min(maxSearchUses, searchReqs) * WEB_SEARCH_FEES_USD.anthropicPerRequest : 0;
  const toolBlock = (json.content ?? []).find(
    (b) => b.type === 'tool_use' && (!b.name || b.name === ctx.tool.name) && b.input && typeof b.input === 'object',
  );
  const text = toolBlock
    ? JSON.stringify(stripAnthropicCiteTags(toolBlock.input))
    : stripAnthropicCiteTags((json.content ?? []).map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n').trim());
  return {
    text,
    modelId: ctx.modelId,
    inputTokens,
    outputTokens,
    costUsd:
      json.usage?.input_tokens !== undefined && json.usage?.output_tokens !== undefined
        ? estimateTokenCostUsd(ctx.modelId, inputTokens, outputTokens) + searchFeeUsd
        : ctx.estimateFallbackCostUsd(ctx.userPrompt, usedSearch),
  };
}
