import { estimateTokenCostUsd, WEB_SEARCH_FEES_USD } from '@councilit/shared';
import { readProviderErrorDetail, type LlmCallResult, type ProviderCallContext } from './types.js';

export async function callGeminiProvider(
  ctx: ProviderCallContext & { responseSchema: Record<string, unknown> },
): Promise<LlmCallResult> {
  if (!ctx.apiKey) throw new Error('GEMINI_API_KEY not configured');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${ctx.modelId}:generateContent?key=${encodeURIComponent(ctx.apiKey)}`;
  const docs = ctx.documents ?? [];
  const sendGemini = (withSearch: boolean) => {
    const promptText = withSearch ? ctx.userPrompt : ctx.stripWebGroundingNote(ctx.userPrompt);
    // Bound thorough thinking tokens so reasoning gets real depth without starving structured JSON or escaping spend ceilings.
    const thinkingCfg = { thinkingConfig: { thinkingBudget: ctx.thorough ? 4096 : 0 } };
    const generationConfig = withSearch
      ? { maxOutputTokens: ctx.maxOutputTokens, ...thinkingCfg }
      : { maxOutputTokens: ctx.maxOutputTokens, responseMimeType: 'application/json', responseSchema: ctx.responseSchema, ...thinkingCfg };
    return ctx.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctx.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: ctx.systemPrompt }] },
        contents: [{
          role: 'user',
          parts: [
            ...docs.map((doc) => ({ inlineData: { mimeType: 'application/pdf', data: doc.base64 } })),
            ...ctx.images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.base64 } })),
            { text: promptText },
          ],
        }],
        generationConfig,
        ...(withSearch ? { tools: [{ google_search: {} }] } : {}),
      }),
    });
  };
  let usedSearch = ctx.useWebSearch;
  let res = await sendGemini(usedSearch);
  if (usedSearch && res.status === 400) {
    await res.body?.cancel().catch(() => undefined);
    usedSearch = false;
    res = await sendGemini(false);
  }
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}${await readProviderErrorDetail(res)}`);
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  };
  const inputTokens = json.usageMetadata?.promptTokenCount ?? ctx.fallbackInputTokens;
  const thoughtsTokens =
    typeof json.usageMetadata?.thoughtsTokenCount === 'number' &&
    Number.isFinite(json.usageMetadata.thoughtsTokenCount) &&
    json.usageMetadata.thoughtsTokenCount > 0
      ? json.usageMetadata.thoughtsTokenCount
      : 0;
  const outputTokens = (json.usageMetadata?.candidatesTokenCount ?? ctx.maxOutputTokens) + thoughtsTokens;
  const searchFeeUsd = usedSearch ? WEB_SEARCH_FEES_USD.googlePerCall : 0;
  return {
    text: (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('\n').trim(),
    modelId: ctx.modelId,
    inputTokens,
    outputTokens,
    costUsd:
      json.usageMetadata?.promptTokenCount !== undefined && json.usageMetadata?.candidatesTokenCount !== undefined
        ? estimateTokenCostUsd(ctx.modelId, inputTokens, outputTokens) + searchFeeUsd
        : ctx.estimateFallbackCostUsd(ctx.userPrompt, usedSearch),
  };
}
