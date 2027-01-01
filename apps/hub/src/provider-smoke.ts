import {
  getModelCatalogEntry,
  HOSTED_DEFAULT_XAI_MODEL,
  resolveGatewayModelSlug,
  type GatewayKind,
  type HostedProviderSource,
  type HostedSeatVendor,
  type ModelVendor,
} from '@councilit/shared';
import { OPENROUTER_URL, VERCEL_AI_GATEWAY_URL, XAI_API_URL } from './providers/gateway.js';

export interface ProviderSmokeResult {
  provider: HostedSeatVendor;
  source: HostedProviderSource;
  mode: 'json' | 'grounding';
  model: string;
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export interface RunHostedProviderSmokeInput {
  anthropicApiKey?: string;
  openaiApiKey?: string;
  geminiApiKey?: string;
  xaiApiKey?: string;
  aiGatewayApiKey?: string;
  openRouterApiKey?: string;
  models: { anthropic: string; openai: string; google: string; xai?: string };
  grounding?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_SMOKE_TIMEOUT_MS = 20_000;

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 6) out = out.split(s).join('[REDACTED]');
  return out.replace(/\s+/g, ' ').trim();
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const tryParse = (s: string): Record<string, unknown> | null => {
    try { const v = JSON.parse(s) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null; }
    catch { return null; }
  };
  const trimmed = raw.trim();
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{'), end = candidate.lastIndexOf('}');
  return start !== -1 && end > start ? tryParse(candidate.slice(start, end + 1)) : null;
}

async function postJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: unknown, secrets: string[], timeoutMs: number): Promise<unknown> {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify(body) });
  if (res.status !== 200) {
    let snippet = `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse((await res.text()).slice(0, 8192)) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
      const parts = [parsed?.error?.code, parsed?.error?.type, parsed?.error?.message].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (parts.length > 0) snippet = redactSecrets(parts.join(': '), secrets).slice(0, 120);
    } catch { /* ignore non-JSON body */ }
    throw new Error(`HTTP ${res.status}: ${snippet}`);
  }
  return res.json();
}

async function probeAnthropic(fetchImpl: typeof fetch, apiKey: string, model: string, grounding: boolean, secrets: string[], timeoutMs: number): Promise<string> {
  const tool = { name: 'emit_smoke', description: 'Return smoke check JSON.', input_schema: { type: 'object', properties: { ok: { type: 'boolean' }, summary: { type: 'string' } }, required: ['ok'] } };
  const prompt = grounding ? 'Use web search to confirm HTTP Semantics RFC number and call emit_smoke with {"ok":true,"summary":"..."}.' : 'Call emit_smoke with {"ok":true}.';
  const json = (await postJson(fetchImpl, 'https://api.anthropic.com/v1/messages', { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, {
    model, max_tokens: grounding ? 512 : 64, system: 'Return strictly valid JSON via the emit_smoke tool.',
    tools: grounding ? [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }, tool] : [tool],
    tool_choice: grounding ? { type: 'auto' } : { type: 'tool', name: tool.name }, messages: [{ role: 'user', content: prompt }],
  }, secrets, timeoutMs)) as { content?: Array<{ type?: string; name?: string; text?: string; input?: Record<string, unknown> }> };
  const toolBlock = (json.content ?? []).find((b) => b.type === 'tool_use' && b.name === tool.name && b.input);
  const raw = toolBlock ? JSON.stringify(toolBlock.input) : (json.content ?? []).map((b) => b.text ?? '').join('\n');
  if (parseJsonObject(raw)?.ok !== true) throw new Error('Invalid structured JSON output');
  return 'HTTP 200 JSON ok';
}

async function probeOpenAi(fetchImpl: typeof fetch, apiKey: string, model: string, grounding: boolean, secrets: string[], timeoutMs: number): Promise<string> {
  const isReasoning = Boolean(getModelCatalogEntry(model)?.isReasoning) || /^(o\d|gpt-5)/i.test(model);
  const effort = /^gpt-5/i.test(model) ? 'minimal' : 'low';
  const schema = { name: 'smoke_check', strict: true, schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, summary: { type: 'string' } }, required: ['ok', 'summary'] } };
  const sys = 'Return ONLY valid JSON matching the schema with ok=true.';
  const user = grounding ? 'Use web search to confirm HTTP Semantics RFC number and return {"ok":true,"summary":"..."}.' : 'Return {"ok":true,"summary":"ok"}.';
  const url = grounding ? 'https://api.openai.com/v1/responses' : 'https://api.openai.com/v1/chat/completions';
  const body = grounding
    ? { model, max_output_tokens: 512, ...(isReasoning ? { reasoning: { effort } } : {}), tools: [{ type: 'web_search_preview' }], max_tool_calls: 1, instructions: sys, input: user, text: { format: { type: 'json_schema', ...schema } } }
    : { model, max_completion_tokens: isReasoning ? 512 : 128, response_format: { type: 'json_schema', json_schema: schema }, ...(isReasoning ? { reasoning_effort: effort } : {}), messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] };
  const json = (await postJson(fetchImpl, url, { Authorization: `Bearer ${apiKey}` }, body, secrets, timeoutMs)) as {
    output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }>; choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = grounding
    ? (typeof json.output_text === 'string' && json.output_text.trim() ? json.output_text : (json.output ?? []).flatMap((o) => o.content ?? []).map((p) => p.text ?? '').join('\n'))
    : (json.choices?.[0]?.message?.content ?? '');
  if (parseJsonObject(raw)?.ok !== true) throw new Error('Invalid structured JSON output');
  return 'HTTP 200 JSON ok';
}

async function probeGoogle(fetchImpl: typeof fetch, apiKey: string, model: string, grounding: boolean, secrets: string[], timeoutMs: number): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const prompt = grounding ? 'Use web search to confirm HTTP Semantics RFC number and return ONLY JSON: {"ok":true,"summary":"..."}.' : 'Return ONLY JSON: {"ok":true,"summary":"ok"}.';
  const disableThinking = /flash/i.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {};
  const generationConfig = grounding
    ? { maxOutputTokens: 512, ...disableThinking }
    : { maxOutputTokens: 128, responseMimeType: 'application/json', responseSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' }, summary: { type: 'STRING' } }, required: ['ok', 'summary'] }, ...disableThinking };
  const json = (await postJson(fetchImpl, url, { 'x-goog-api-key': apiKey }, {
    systemInstruction: { parts: [{ text: 'Return ONLY valid JSON.' }] }, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig, ...(grounding ? { tools: [{ google_search: {} }] } : {}),
  }, secrets, timeoutMs)) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const raw = (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('\n');
  if (parseJsonObject(raw)?.ok !== true) throw new Error('Invalid structured JSON output');
  return 'HTTP 200 JSON ok';
}

function assertValidSmokeJson(raw: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    throw new Error('Invalid structured JSON output');
  }
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  if (!obj || !Object.hasOwn(obj, 'ok') || obj.ok !== true || !Object.hasOwn(obj, 'summary') || typeof obj.summary !== 'string' || !obj.summary.trim()) {
    throw new Error('Invalid structured JSON output');
  }
}

interface OpenAiCompatibleSmokeResponse {
  error?: unknown;
  citations?: unknown[];
  choices?: Array<{
    error?: unknown;
    finish_reason?: unknown;
    message?: {
      content?: unknown;
      refusal?: unknown;
      annotations?: Array<{ type?: unknown; url?: unknown; url_citation?: { url?: unknown } }>;
    };
  }>;
}

function assertOpenAiCompatibleSmokeOk(json: OpenAiCompatibleSmokeResponse): void {
  const choice = json.choices?.[0];
  if (
    json.error ||
    choice?.error ||
    choice?.finish_reason === 'error' ||
    choice?.finish_reason === 'content_filter' ||
    (typeof choice?.message?.refusal === 'string' && choice.message.refusal.trim().length > 0)
  ) {
    throw new Error('Provider returned completion error');
  }
  assertValidSmokeJson(typeof choice?.message?.content === 'string' ? choice.message.content : '');
}

function isValidHttpUrl(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  try {
    const parsed = new URL(val.trim());
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

async function probeXai(fetchImpl: typeof fetch, apiKey: string, model: string, grounding: boolean, secrets: string[], timeoutMs: number): Promise<string> {
  if (grounding) throw new Error('Live web grounding is not supported via direct xAI chat/completions');
  const bareModel = model.replace(/^(?:x-ai|xai)\//i, '');
  const json = (await postJson(fetchImpl, XAI_API_URL, { Authorization: `Bearer ${apiKey}` }, {
    model: bareModel, max_tokens: 128, response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: 'Return ONLY valid JSON with boolean "ok": true and string "summary".' }, { role: 'user', content: 'Return ONLY JSON: {"ok":true,"summary":"ok"}.' }],
  }, secrets, timeoutMs)) as OpenAiCompatibleSmokeResponse;
  assertOpenAiCompatibleSmokeOk(json);
  return 'HTTP 200 JSON ok';
}

async function probeGateway(
  fetchImpl: typeof fetch, gateway: GatewayKind, vendor: HostedSeatVendor, apiKey: string, model: string, grounding: boolean, secrets: string[], timeoutMs: number,
): Promise<string> {
  const isOr = gateway === 'openrouter';
  if (grounding && !isOr) throw new Error('Live web grounding is not supported via Vercel AI Gateway');
  const useWeb = isOr && grounding;
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, ...(isOr ? { 'HTTP-Referer': 'https://councilit.ai', 'X-Title': 'Council It' } : {}) };
  const prompt = useWeb ? 'Use web search to confirm HTTP Semantics RFC number and return ONLY JSON: {"ok":true,"summary":"..."}.' : 'Return ONLY JSON: {"ok":true,"summary":"ok"}.';
  const json = (await postJson(fetchImpl, isOr ? OPENROUTER_URL : VERCEL_AI_GATEWAY_URL, headers, {
    model: resolveGatewayModelSlug(model, gateway, vendor), max_tokens: useWeb ? 512 : 128, response_format: { type: 'json_object' },
    ...(useWeb ? { plugins: [{ id: 'web', max_results: 1 }] } : {}),
    messages: [{ role: 'system', content: 'Return ONLY valid JSON with boolean "ok": true and string "summary".' }, { role: 'user', content: prompt }],
  }, secrets, timeoutMs)) as OpenAiCompatibleSmokeResponse;
  assertOpenAiCompatibleSmokeOk(json);
  if (useWeb) {
    const annotations = json.choices?.[0]?.message?.annotations;
    const hasCitation =
      (Array.isArray(annotations) &&
        annotations.some(
          (a) =>
            Boolean(a) &&
            typeof a === 'object' &&
            a.type === 'url_citation' &&
            (isValidHttpUrl(a.url_citation?.url) || isValidHttpUrl(a.url)),
        )) ||
      (Array.isArray(json.citations) && json.citations.some((c) => isValidHttpUrl(c)));
    if (!hasCitation) throw new Error('OpenRouter grounding response contained no valid web search citation URL');
  }
  return `HTTP 200 JSON ok (${gateway})`;
}

export async function runHostedProviderSmoke(input: RunHostedProviderSmokeInput): Promise<ProviderSmokeResult[]> {
  const fetchImpl = input.fetchImpl ?? fetch, timeoutMs = input.timeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS, grounding = Boolean(input.grounding);
  const directKeys: Record<ModelVendor, string> = { anthropic: (input.anthropicApiKey ?? '').trim(), openai: (input.openaiApiKey ?? '').trim(), google: (input.geminiApiKey ?? '').trim() };
  const xaiKey = (input.xaiApiKey ?? '').trim();
  const xaiModel = (input.models.xai ?? '').trim();
  const aiGw = (input.aiGatewayApiKey ?? '').trim(), orKey = (input.openRouterApiKey ?? '').trim();
  const secrets = [...Object.values(directKeys), xaiKey, aiGw, orKey].filter(Boolean);
  const targets: Array<{ provider: HostedSeatVendor; source: Exclude<HostedProviderSource, 'none'>; apiKey: string; model: string }> = [
    ...(['anthropic', 'openai', 'google'] as const).flatMap(
      (provider): Array<{ provider: HostedSeatVendor; source: Exclude<HostedProviderSource, 'none'>; apiKey: string; model: string }> => {
        const model = input.models[provider];
        if (directKeys[provider]) return [{ provider, source: 'direct', apiKey: directKeys[provider], model }];
        if (aiGw) return [{ provider, source: 'vercel_ai_gateway', apiKey: aiGw, model }];
        return orKey ? [{ provider, source: 'openrouter', apiKey: orKey, model }] : [];
      },
    ),
    ...(xaiKey
      ? [{ provider: 'xai' as const, source: 'direct' as const, apiKey: xaiKey, model: xaiModel || HOSTED_DEFAULT_XAI_MODEL }]
      : xaiModel && aiGw
        ? [{ provider: 'xai' as const, source: 'vercel_ai_gateway' as const, apiKey: aiGw, model: xaiModel }]
        : xaiModel && orKey
          ? [{ provider: 'xai' as const, source: 'openrouter' as const, apiKey: orKey, model: xaiModel }]
          : []),
  ];
  return Promise.all(targets.map(async ({ provider, source, apiKey, model }): Promise<ProviderSmokeResult> => {
    const started = Date.now();
    try {
      const detail = source === 'direct'
        ? await (provider === 'anthropic' ? probeAnthropic : provider === 'openai' ? probeOpenAi : provider === 'google' ? probeGoogle : probeXai)(fetchImpl, apiKey, model, grounding, secrets, timeoutMs)
        : await probeGateway(fetchImpl, source, provider, apiKey, model, grounding, secrets, timeoutMs);
      return { provider, source, mode: grounding ? 'grounding' : 'json', model, ok: true, latencyMs: Date.now() - started, detail };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { provider, source, mode: grounding ? 'grounding' : 'json', model, ok: false, latencyMs: Date.now() - started, detail: redactSecrets(msg, secrets).slice(0, 120) };
    }
  }));
}
