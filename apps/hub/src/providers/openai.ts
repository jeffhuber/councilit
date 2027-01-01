import { estimateTokenCostUsd, WEB_SEARCH_FEES_USD } from '@councilit/shared';
import { readProviderErrorDetail, type LlmCallResult, type ProviderCallContext } from './types.js';

export interface OpenAiResponseFormat {
  type: 'json_schema';
  json_schema: { name: string; strict: boolean; schema: Record<string, unknown> };
}

export type StructuredOutputMode = 'proposer' | 'proposal' | 'critic' | 'critique' | 'chair' | 'rubric';

const S_STR = { type: 'string' };
const S_NUM = { type: 'number' };
const S_RUBRIC_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: { seatId: S_STR, accuracy: S_NUM, alpha: S_NUM, critique: S_NUM, discipline: S_NUM, notes: S_STR },
  required: ['seatId', 'accuracy', 'alpha', 'critique', 'discipline', 'notes'],
};
const S_FINDING = {
  type: 'object',
  additionalProperties: false,
  properties: { severity: { type: 'string', enum: ['P0', 'P1', 'P2'] }, summary: S_STR, evidence: S_STR, proposedFix: S_STR, citedUrls: { type: 'array', items: S_STR } },
  required: ['severity', 'summary', 'evidence', 'proposedFix', 'citedUrls'],
};
const S_DISP = {
  type: 'object',
  additionalProperties: false,
  properties: { findingId: S_STR, decision: { type: 'string', enum: ['accepted', 'rejected'] }, reason: S_STR },
  required: ['findingId', 'decision', 'reason'],
};

export function buildOpenAiResponseFormat(mode: StructuredOutputMode, isDesign: boolean): OpenAiResponseFormat {
  if (mode === 'rubric') {
    return {
      type: 'json_schema',
      json_schema: {
        name: 'council_rubric_judge',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { evaluations: { type: 'array', items: S_RUBRIC_ITEM } },
          required: ['evaluations'],
        },
      },
    };
  }
  if (mode === 'proposer' || mode === 'proposal') {
    const props = { summary: S_STR, body: S_STR, ...(isDesign ? { artifactHtml: S_STR } : {}) };
    return { type: 'json_schema', json_schema: { name: isDesign ? 'council_design_proposer' : 'council_proposer', strict: true, schema: { type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) } } };
  }
  if (mode === 'critic' || mode === 'critique') {
    const props = { summary: S_STR, body: S_STR, signOff: { type: 'boolean' }, findings: { type: 'array', items: S_FINDING } };
    return { type: 'json_schema', json_schema: { name: 'council_critic', strict: true, schema: { type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) } } };
  }
  const props = {
    markdown: S_STR,
    ...(isDesign ? { artifactHtml: S_STR } : {}),
    whatCouldChange: S_STR,
    versionNote: S_STR,
    gateOutcomeHint: { type: 'string', enum: ['ready_to_accept', 'needs_evidence', 'needs_preference'] },
    dispositions: { type: 'array', items: S_DISP },
  };
  return { type: 'json_schema', json_schema: { name: isDesign ? 'council_design_chair' : 'council_chair', strict: true, schema: { type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) } } };
}

export async function callOpenAiProvider(
  ctx: ProviderCallContext & { responseFormat: OpenAiResponseFormat },
): Promise<LlmCallResult> {
  if (!ctx.apiKey) throw new Error('OPENAI_API_KEY not configured');
  const isReasoningModel = /^(o\d|gpt-5)/i.test(ctx.modelId);
  const reasoningEffort = ctx.thorough ? (ctx.maxOutputTokens >= 6000 ? 'medium' : 'low') : 'minimal';
  const maxSearchCalls = ctx.thorough ? 8 : 3;
  const docs = ctx.documents ?? [];
  const hasMedia = ctx.images.length > 0 || docs.length > 0;
  if (ctx.useWebSearch || docs.length > 0) {
    const buildResponsesInput = (promptText: string) =>
      hasMedia
        ? [{
            role: 'user' as const,
            content: [
              ...docs.map((doc) => ({
                type: 'input_file' as const,
                filename: doc.filename,
                file_data: `data:application/pdf;base64,${doc.base64}`,
              })),
              ...ctx.images.map((img) => ({
                type: 'input_image' as const,
                image_url: `data:${img.mimeType};base64,${img.base64}`,
                detail: 'high' as const,
              })),
              { type: 'input_text' as const, text: promptText },
            ],
          }]
        : promptText;
    const sendResponses = (withSearch: boolean) => {
      const promptText = withSearch || !ctx.useWebSearch ? ctx.userPrompt : ctx.stripWebGroundingNote(ctx.userPrompt);
      return ctx.fetchImpl('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.apiKey}` },
        signal: ctx.signal,
        body: JSON.stringify({
          model: ctx.modelId,
          max_output_tokens: ctx.maxOutputTokens,
          ...(isReasoningModel ? { reasoning: { effort: reasoningEffort } } : {}),
          ...(withSearch ? { tools: [{ type: 'web_search_preview' }], max_tool_calls: maxSearchCalls } : {}),
          instructions: ctx.systemPrompt,
          input: buildResponsesInput(promptText),
          text: { format: { type: 'json_schema', ...ctx.responseFormat.json_schema } },
        }),
      });
    };
    let usedSearch = ctx.useWebSearch;
    let respRes = await sendResponses(usedSearch);
    if (usedSearch && respRes.status === 400 && docs.length > 0) {
      await respRes.body?.cancel().catch(() => undefined);
      usedSearch = false;
      respRes = await sendResponses(false);
    }
    if (respRes.status !== 400 || docs.length > 0) {
      if (!respRes.ok) throw new Error(`OpenAI HTTP ${respRes.status}${await readProviderErrorDetail(respRes)}`);
      const json = (await respRes.json()) as {
        status?: string;
        output_text?: string;
        output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const inputTokens = json.usage?.input_tokens ?? ctx.fallbackInputTokens;
      const outputTokens = json.usage?.output_tokens ?? ctx.maxOutputTokens;
      const searchCalls = usedSearch ? (json.output ?? []).filter((o) => o.type === 'web_search_call').length : 0;
      const searchFeeUsd = usedSearch ? Math.max(1, searchCalls) * WEB_SEARCH_FEES_USD.openaiPerCall : 0;
      const text =
        typeof json.output_text === 'string' && json.output_text.trim()
          ? json.output_text.trim()
          : (json.output ?? []).flatMap((i) => i.content ?? []).map((p) => (typeof p.text === 'string' ? p.text : '')).join('\n').trim();
      const promptUsed = usedSearch || !ctx.useWebSearch ? ctx.userPrompt : ctx.stripWebGroundingNote(ctx.userPrompt);
      return {
        text: json.status === 'incomplete' && !text ? '' : text,
        modelId: ctx.modelId,
        inputTokens,
        outputTokens,
        costUsd:
          json.usage?.input_tokens !== undefined && json.usage?.output_tokens !== undefined
            ? estimateTokenCostUsd(ctx.modelId, inputTokens, outputTokens) + searchFeeUsd
            : ctx.estimateFallbackCostUsd(promptUsed, usedSearch),
      };
    }
    await respRes.body?.cancel().catch(() => undefined);
  }
  const ungroundedPrompt = ctx.useWebSearch ? ctx.stripWebGroundingNote(ctx.userPrompt) : ctx.userPrompt;
  const res = await ctx.fetchImpl('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.apiKey}` },
    signal: ctx.signal,
    body: JSON.stringify({
      model: ctx.modelId,
      max_completion_tokens: ctx.maxOutputTokens,
      response_format: ctx.responseFormat,
      ...(isReasoningModel ? { reasoning_effort: reasoningEffort } : {}),
      messages: [
        { role: 'system', content: ctx.systemPrompt },
        {
          role: 'user',
          content:
            ctx.images.length > 0
              ? [{ type: 'text' as const, text: ungroundedPrompt }, ...ctx.images.map((img) => ({ type: 'image_url' as const, image_url: { url: `data:${img.mimeType};base64,${img.base64}`, detail: 'high' as const } }))]
              : ungroundedPrompt,
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}${await readProviderErrorDetail(res)}`);
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const inputTokens = json.usage?.prompt_tokens ?? ctx.fallbackInputTokens;
  const outputTokens = json.usage?.completion_tokens ?? ctx.maxOutputTokens;
  return {
    text: json.choices?.[0]?.message?.content?.trim() ?? '',
    modelId: ctx.modelId,
    inputTokens,
    outputTokens,
    costUsd:
      json.usage?.prompt_tokens !== undefined && json.usage?.completion_tokens !== undefined
        ? estimateTokenCostUsd(ctx.modelId, inputTokens, outputTokens)
        : ctx.estimateFallbackCostUsd(ungroundedPrompt, false),
  };
}
