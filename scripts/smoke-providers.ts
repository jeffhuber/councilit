import { HOSTED_DEFAULT_MODELS, HOSTED_DEFAULT_XAI_MODEL, getModelCatalogEntry, type HostedSeatVendor } from '../packages/shared/src/models.js';

const PROBE_TIMEOUT_MS = 25_000;

interface SmokeResult {
  provider: HostedSeatVendor;
  mode: 'json' | 'grounding';
  model: string;
  ok: boolean;
  latencyMs: number;
  detail: string;
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 6) out = out.split(s).join('[REDACTED]');
  return out.replace(/\s+/g, ' ').trim();
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(s) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const trimmed = raw.trim();
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  return start !== -1 && end > start ? tryParse(candidate.slice(start, end + 1)) : null;
}

function isValidProbeJson(obj: Record<string, unknown> | null): boolean {
  if (!obj || obj.ok === false) return false;
  if (obj.ok === true) return true;
  return typeof obj.summary === 'string' && obj.summary.trim().length > 0 && typeof obj.body === 'string' && obj.body.trim().length > 0;
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, secrets: string[]): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    body: JSON.stringify(body),
  });
  if (res.status !== 200) {
    let snippet = `HTTP ${res.status}`;
    try {
      const rawBody = await res.text();
      const parsed = JSON.parse(rawBody.slice(0, 8192)) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
      const parts = [parsed?.error?.code, parsed?.error?.type, parsed?.error?.message].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (parts.length > 0) snippet = redactSecrets(parts.join(': '), secrets).slice(0, 120);
    } catch {
      // Ignore non-JSON error body
    }
    throw new Error(`HTTP ${res.status}: ${snippet}`);
  }
  return res.json();
}

async function probeAnthropic(apiKey: string, model: string, grounding: boolean, secrets: string[]): Promise<string> {
  const tool = {
    name: 'emit_smoke',
    description: 'Return smoke check JSON.',
    input_schema: { type: 'object', properties: { ok: { type: 'boolean' }, summary: { type: 'string' } }, required: ['ok'] },
  };
  const prompt = grounding
    ? 'Use web search to check the RFC number for HTTP Semantics (RFC 9110) and respond via emit_smoke with {"ok":true,"summary":"..."}.'
    : 'Respond via emit_smoke with {"ok":true}.';
  const json = (await postJson(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    {
      model,
      max_tokens: grounding ? 512 : 64,
      system: 'Return strictly valid JSON via the emit_smoke tool.',
      tools: grounding ? [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }, tool] : [tool],
      tool_choice: grounding ? { type: 'auto' } : { type: 'tool', name: tool.name },
      messages: [{ role: 'user', content: prompt }],
    },
    secrets,
  )) as { content?: Array<{ type?: string; name?: string; text?: string; input?: Record<string, unknown> }> };
  const toolBlock = (json.content ?? []).find((b) => b.type === 'tool_use' && b.name === tool.name && b.input);
  const raw = toolBlock ? JSON.stringify(toolBlock.input) : (json.content ?? []).map((b) => b.text ?? '').join('\n');
  if (!isValidProbeJson(parseJsonObject(raw))) throw new Error('Invalid structured JSON output');
  return 'HTTP 200 JSON ok';
}

async function probeOpenAI(apiKey: string, model: string, grounding: boolean, secrets: string[]): Promise<string> {
  const isReasoning = Boolean(getModelCatalogEntry(model)?.isReasoning) || /^(o\d|gpt-5)/i.test(model);
  const effort = /^gpt-5/i.test(model) ? 'minimal' : 'low';
  const schema = {
    name: 'smoke_check',
    strict: true,
    schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, summary: { type: 'string' } }, required: ['ok', 'summary'] },
  };
  const sys = 'Return ONLY valid JSON matching the schema with ok=true.';
  const user = grounding
    ? 'Use web search to check the RFC number for HTTP Semantics and return {"ok":true,"summary":"one short sentence"}.'
    : 'Return {"ok":true,"summary":"ok"}.';
  const url = grounding ? 'https://api.openai.com/v1/responses' : 'https://api.openai.com/v1/chat/completions';
  const body = grounding
    ? { model, max_output_tokens: 512, ...(isReasoning ? { reasoning: { effort } } : {}), tools: [{ type: 'web_search_preview' }], max_tool_calls: 1, instructions: sys, input: user, text: { format: { type: 'json_schema', ...schema } } }
    : { model, max_completion_tokens: isReasoning ? 512 : 128, response_format: { type: 'json_schema', json_schema: schema }, ...(isReasoning ? { reasoning_effort: effort } : {}), messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] };
  const json = (await postJson(url, { Authorization: `Bearer ${apiKey}` }, body, secrets)) as {
    output_text?: string;
    output?: Array<{ content?: Array<{ text?: string }> }>;
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = grounding
    ? (typeof json.output_text === 'string' && json.output_text.trim()
        ? json.output_text
        : (json.output ?? []).flatMap((o) => o.content ?? []).map((p) => p.text ?? '').join('\n'))
    : (json.choices?.[0]?.message?.content ?? '');
  if (!isValidProbeJson(parseJsonObject(raw))) throw new Error('Invalid structured JSON output');
  return 'HTTP 200 JSON ok';
}

async function probeGoogle(apiKey: string, model: string, grounding: boolean, secrets: string[]): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const prompt = grounding
    ? 'Use web search to check the RFC number for HTTP Semantics and respond ONLY with JSON: {"ok":true,"summary":"one short sentence"}.'
    : 'Respond ONLY with JSON: {"ok":true,"summary":"ok"}.';
  const generationConfig = grounding
    ? { maxOutputTokens: 512, thinkingConfig: { thinkingBudget: 0 } }
    : { maxOutputTokens: 128, responseMimeType: 'application/json', responseSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' }, summary: { type: 'STRING' } }, required: ['ok', 'summary'] }, thinkingConfig: { thinkingBudget: 0 } };
  const json = (await postJson(
    url,
    { 'x-goog-api-key': apiKey },
    { systemInstruction: { parts: [{ text: 'Return ONLY valid JSON.' }] }, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig, ...(grounding ? { tools: [{ google_search: {} }] } : {}) },
    secrets,
  )) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const raw = (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('\n');
  if (!isValidProbeJson(parseJsonObject(raw))) throw new Error('Invalid structured JSON output');
  return 'HTTP 200 JSON ok';
}

async function probeXai(apiKey: string, model: string, grounding: boolean, secrets: string[]): Promise<string> {
  if (grounding) throw new Error('Live web grounding is not supported via direct xAI chat/completions');
  const bareModel = model.replace(/^(?:x-ai|xai)\//i, '');
  const json = (await postJson(
    'https://api.x.ai/v1/chat/completions',
    { Authorization: `Bearer ${apiKey}` },
    {
      model: bareModel,
      max_tokens: 128,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Return ONLY valid JSON with boolean "ok": true and string "summary".' },
        { role: 'user', content: 'Return ONLY JSON: {"ok":true,"summary":"ok"}.' },
      ],
    },
    secrets,
  )) as { error?: unknown; choices?: Array<{ error?: unknown; finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }> };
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '');
  } catch {
    throw new Error('Invalid structured JSON output');
  }
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  if (!obj || !Object.hasOwn(obj, 'ok') || obj.ok !== true || !Object.hasOwn(obj, 'summary') || typeof obj.summary !== 'string' || !obj.summary.trim()) {
    throw new Error('Invalid structured JSON output');
  }
  return 'HTTP 200 JSON ok';
}

async function runProbe(provider: HostedSeatVendor, apiKey: string, model: string, grounding: boolean, secrets: string[]): Promise<SmokeResult> {
  const started = Date.now();
  try {
    const fn = provider === 'anthropic' ? probeAnthropic : provider === 'openai' ? probeOpenAI : provider === 'google' ? probeGoogle : probeXai;
    const detail = await fn(apiKey, model, grounding, secrets);
    return { provider, mode: grounding ? 'grounding' : 'json', model, ok: true, latencyMs: Date.now() - started, detail };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { provider, mode: grounding ? 'grounding' : 'json', model, ok: false, latencyMs: Date.now() - started, detail: redactSecrets(msg, secrets).slice(0, 120) };
  }
}

async function main(): Promise<void> {
  const testGrounding = process.argv.slice(2).includes('--grounding');
  const allConfigs: Array<{ provider: HostedSeatVendor; apiKey: string; model: string }> = [
    { provider: 'anthropic', apiKey: (process.env.ANTHROPIC_API_KEY ?? '').trim(), model: (process.env.HOSTED_ANTHROPIC_MODEL ?? '').trim() || HOSTED_DEFAULT_MODELS.anthropic },
    { provider: 'openai', apiKey: (process.env.OPENAI_API_KEY ?? '').trim(), model: (process.env.HOSTED_OPENAI_MODEL ?? '').trim() || HOSTED_DEFAULT_MODELS.openai },
    { provider: 'google', apiKey: (process.env.GEMINI_API_KEY ?? '').trim(), model: (process.env.HOSTED_GEMINI_MODEL ?? '').trim() || HOSTED_DEFAULT_MODELS.google },
    { provider: 'xai', apiKey: (process.env.XAI_API_KEY ?? '').trim(), model: (process.env.HOSTED_XAI_MODEL ?? '').trim() || HOSTED_DEFAULT_XAI_MODEL },
  ];
  const configs = allConfigs.filter((c) => c.apiKey.length > 0);
  if (configs.length === 0) {
    console.error('No cloud provider API keys configured. Set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or XAI_API_KEY.');
    process.exit(1);
  }
  const secrets = configs.map((c) => c.apiKey);
  const jobs = configs.flatMap((c) => [
    runProbe(c.provider, c.apiKey, c.model, false, secrets),
    ...(testGrounding ? [runProbe(c.provider, c.apiKey, c.model, true, secrets)] : []),
  ]);
  const results = await Promise.all(jobs);
  const rows = [
    ['PROVIDER', 'MODE', 'MODEL', 'STATUS', 'LATENCY', 'DETAIL'],
    ...results.map((r) => [r.provider, r.mode, r.model, r.ok ? 'PASS' : 'FAIL', `${r.latencyMs}ms`, r.detail]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i])).join('  '));
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

main().catch((err) => {
  console.error(`Smoke check failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
