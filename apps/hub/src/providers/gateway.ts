import { estimateTokenCostUsd, resolveGatewayModelSlug, type GatewayKind, type HostedSeatVendor } from '@councilit/shared';
import { buildOpenAiResponseFormat, type StructuredOutputMode } from './openai.js';
import { readProviderErrorDetail, type LlmCallResult, type ProviderCallContext } from './types.js';

export const VERCEL_AI_GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/chat/completions';
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const XAI_API_URL = 'https://api.x.ai/v1/chat/completions';
const OPENROUTER_WEB_SEARCH_FEE_USD = 0.02;

export async function callGatewayProvider(
  gateway: GatewayKind | 'xai_direct',
  vendor: HostedSeatVendor,
  ctx: ProviderCallContext,
  mode: StructuredOutputMode,
  isDesign: boolean,
): Promise<LlmCallResult> {
  const isOpenRouter = gateway === 'openrouter';
  const isXaiDirect = gateway === 'xai_direct';
  if (!ctx.apiKey) throw new Error(`${isXaiDirect ? 'XAI_API_KEY' : isOpenRouter ? 'OPENROUTER_API_KEY' : 'AI_GATEWAY_API_KEY'} not configured`);
  const url = isXaiDirect ? XAI_API_URL : isOpenRouter ? OPENROUTER_URL : VERCEL_AI_GATEWAY_URL;
  const label = isXaiDirect ? 'xAI' : isOpenRouter ? 'OpenRouter' : 'Vercel AI Gateway';
  const gatewayModel = isXaiDirect ? ctx.modelId.replace(/^(?:x-ai|xai)\//i, '') : resolveGatewayModelSlug(ctx.modelId, gateway, vendor);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${ctx.apiKey}`,
    ...(isOpenRouter ? { 'HTTP-Referer': 'https://councilit.ai', 'X-Title': 'Council It' } : {}),
  };
  const schemaFormat = buildOpenAiResponseFormat(mode, isDesign);

  const docs = isOpenRouter ? (ctx.documents ?? []) : [];
  const hasMedia = ctx.images.length > 0 || docs.length > 0;
  const send = (withSearch: boolean, jsonObjectFallback: boolean) => {
    const promptText = withSearch ? ctx.userPrompt : ctx.useWebSearch ? ctx.stripWebGroundingNote(ctx.userPrompt) : ctx.userPrompt;
    const systemText = jsonObjectFallback
      ? `${ctx.systemPrompt}\n\nRespond ONLY with a valid JSON object matching the requested schema.`
      : ctx.systemPrompt;
    const userContent = hasMedia
      ? [
          { type: 'text' as const, text: promptText },
          ...docs.map((doc) => ({
            type: 'file' as const,
            file: { filename: doc.filename, file_data: `data:application/pdf;base64,${doc.base64}` },
          })),
          ...ctx.images.map((img) => ({ type: 'image_url' as const, image_url: { url: `data:${img.mimeType};base64,${img.base64}`, detail: 'high' as const } })),
        ]
      : promptText;
    return ctx.fetchImpl(url, {
      method: 'POST',
      headers,
      signal: ctx.signal,
      body: JSON.stringify({
        model: gatewayModel,
        max_tokens: ctx.maxOutputTokens,
        response_format: jsonObjectFallback ? { type: 'json_object' } : schemaFormat,
        ...(withSearch ? { plugins: [{ id: 'web', max_results: ctx.thorough ? 8 : 3 }] } : {}),
        messages: [{ role: 'system', content: systemText }, { role: 'user', content: userContent }],
      }),
    });
  };

  let usedSearch = isOpenRouter && ctx.useWebSearch;
  let res = await send(usedSearch, false);
  if (usedSearch && res.status === 400) {
    await res.body?.cancel().catch(() => undefined);
    usedSearch = false;
    res = await send(false, false);
  }
  if (res.status === 400) {
    await res.body?.cancel().catch(() => undefined);
    res = await send(false, true);
  }
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}${await readProviderErrorDetail(res, [ctx.apiKey])}`);
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
      cost?: number;
      cost_in_usd_ticks?: number;
    };
  };
  const rawContent = json.choices?.[0]?.message?.content;
  const text = typeof rawContent === 'string'
    ? rawContent.trim()
    : Array.isArray(rawContent) ? rawContent.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n').trim() : '';
  const hasTokens =
    typeof json.usage?.prompt_tokens === 'number' && Number.isFinite(json.usage.prompt_tokens) && json.usage.prompt_tokens >= 0 &&
    typeof json.usage?.completion_tokens === 'number' && Number.isFinite(json.usage.completion_tokens) && json.usage.completion_tokens >= 0;
  const inputTokens = hasTokens ? json.usage!.prompt_tokens! : ctx.fallbackInputTokens;
  const rawCompletionTokens = hasTokens ? json.usage!.completion_tokens! : ctx.maxOutputTokens;
  const reasoningTokens =
    hasTokens &&
    typeof json.usage?.completion_tokens_details?.reasoning_tokens === 'number' &&
    Number.isFinite(json.usage.completion_tokens_details.reasoning_tokens) &&
    json.usage.completion_tokens_details.reasoning_tokens > 0
      ? json.usage.completion_tokens_details.reasoning_tokens
      : 0;
  const totalTokens = json.usage?.total_tokens;
  const outputTokens =
    hasTokens &&
    reasoningTokens > 0 &&
    typeof totalTokens === 'number' &&
    Number.isFinite(totalTokens) &&
    totalTokens >= inputTokens + rawCompletionTokens + reasoningTokens
      ? rawCompletionTokens + reasoningTokens
      : rawCompletionTokens;
  const searchFeeUsd = usedSearch ? OPENROUTER_WEB_SEARCH_FEE_USD : 0;
  const reportedTicks = isXaiDirect ? json.usage?.cost_in_usd_ticks : undefined;
  const reportedCost =
    typeof json.usage?.cost === 'number' && Number.isFinite(json.usage.cost) && json.usage.cost >= 0
      ? json.usage.cost
      : typeof reportedTicks === 'number' && Number.isFinite(reportedTicks) && reportedTicks >= 0
        ? reportedTicks / 1e10
        : undefined;
  const promptUsed = usedSearch ? ctx.userPrompt : ctx.useWebSearch ? ctx.stripWebGroundingNote(ctx.userPrompt) : ctx.userPrompt;
  const costUsd = reportedCost !== undefined
    ? reportedCost
    : hasTokens ? estimateTokenCostUsd(ctx.modelId, inputTokens, outputTokens) + searchFeeUsd : ctx.estimateFallbackCostUsd(promptUsed, usedSearch);
  return { text, modelId: ctx.modelId, inputTokens, outputTokens, costUsd };
}
